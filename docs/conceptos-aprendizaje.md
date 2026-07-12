# Conceptos de Aprendizaje: Persistencia de Datos & Mock Server Configurable

> Documento vivo para registrar conceptos clave del proyecto `credit-card-validation-api`.
> Objetivo: aprender persistencia de datos real mientras construyes un mock server configurable (latencia, errores, webhooks, 3DS simulado).

---

## 1. Arquitectura Actual del Proyecto

```
src/
├── app.ts                      # Entry point
├── config/                     # Configuración centralizada
│   ├── envs.ts                 # Variables de entorno (env-var)
│   ├── validateCard.ts         # Algoritmo Luhn
│   ├── regular-exp.ts          # Regex tarjetas (VISA/Mastercard)
│   ├── updateTransactionStatus.ts  # Simulación async estado
│   ├── delay.ts                # Helper setTimeout
│   ├── swagger.ts              # OpenAPI spec
│   ├── mock-config.ts          # Config runtime mock (NUEVO)
│   └── mock-middleware.ts      # Middlewares latencia/errores (NUEVO)
├── data/
│   └── postgres-db/index.ts    # PrismaClient singleton
├── domain/                     # Capa de dominio (pura, sin framework)
│   ├── entities/               # TokenEntity, TransactionEntity, PaymentMethodEntity
│   ├── dtos/                   # CreateTokenDto, CreateTransactionDto, GetTransactionDto
│   └── errors/custom.error.ts  # CustomError con statusCode
├── presentation/               # Capa de presentación (Express)
│   ├── server.ts               # Express setup + Swagger UI
│   ├── routes.ts               # Agrupa TokenRoutes + TransactionRoutes
│   ├── token/
│   │   ├── controller.ts
│   │   ├── routes.ts           # Swagger docs inline
│   │   └── services/token.service.ts
│   ├── transaction/
│   │   ├── controller.ts
│   │   ├── routes.ts
│   │   └── services/transaction.service.ts
│   └── mock/                   # Admin API runtime config (NUEVO)
│       └── routes.ts
└── prisma/
    └── schema.prisma           # Modelos: Token, Transaction, PaymentMethod + enums
```

---

## 2. Conceptos de Persistencia de Datos (Core Learning)

### 2.1. Prisma como ORM Type-Safe
- **Code-first**: `schema.prisma` → `prisma migrate dev` → `prisma generate` → cliente tipado.
- **PrismaClient** = Unit of Work + Repository implícito.
- **Relaciones**: `Token 1—N PaymentMethod 1—1 Transaction`.

### 2.2. Transacciones ACID
```typescript
// En transaction.service.ts
const newTransaction = await prisma.transaction.create({
  data: { ... },
  include: { paymentMethod: true }
});
// Prisma envuelve en BEGIN/COMMIT automático.
// Para multi-operaciones atómicas:
await prisma.$transaction([
  prisma.token.update(...),
  prisma.transaction.create(...)
]);
```

### 2.3. Migraciones Versionadas
- `prisma migrate dev` → crea SQL en `prisma/migrations/`.
- `prisma migrate deploy` → CI/CD producción.
- **Regla**: nunca editar migraciones aplicadas; crear nueva.

### 2.4. Índices y Constraints
```prisma
model Token {
  value String @unique
  @@index([brand])
}
model Transaction {
  reference String @unique
  @@index([status])
  @@index([customer_email])
}
```
- `@unique` = constraint + índice.
- `@@index` = solo índice (filtros frecuentes).

### 2.5. Concurrencia Optimista
```prisma
model Transaction {
  version Int @default(1) // o updatedAt
}
```
```typescript
await prisma.transaction.update({
  where: { id, version: currentVersion },
  data: { status: 'APPROVED', version: { increment: 1 } }
});
// Lanza P2025 si versión cambió → reintentar.
```

### 2.6. Connection Pooling & Lifecycle
```typescript
// datasource db { url = env("POSTGRES_URL") }
// pool size configurable: connection_limit=10
// Graceful shutdown:
process.on('SIGTERM', async () => {
  await prisma.$disconnect();
  process.exit(0);
});
```

### 2.7. Raw SQL cuando hace falta
```typescript
const result = await prisma.$queryRaw`SELECT * FROM transactions WHERE status = 'PENDING' FOR UPDATE`;
await prisma.$executeRaw`UPDATE tokens SET last_used = NOW() WHERE id = ${tokenId}`;
```

### 2.8. Testing con BD Real
- **Testcontainers** (Docker) → Postgres efímero por test suite.
- `prisma migrate reset --force` + seed antes de cada suite.
- Factories: `createMockToken()`, `createMockTransaction()`.

---

## 3. Conceptos de Pagos / Dominio (Para Simular Bien)

### 3.1. Tokenización (PCI DSS Scope Reduction)
- **Nunca** guardar PAN completo.
- Guardar: `token`, `last_four`, `brand`, `exp_month`, `exp_year`, `card_holder`.
- Luhn check en `validateCard.ts`.

### 3.2. Flujo Transacción Típico
```
POST /token          → 201 { token: "tok_test_..." }
POST /transactions   → 201 { status: "PENDING", id: "txn_..." }
   ↓ (async 12s simulado)
   → APPROVED / REJECTED
GET /transactions/:id
```

### 3.3. Idempotencia (Clave para Mock Realista)
- Header `Idempotency-Key: <uuid>`.
- Guardar `idempotency_key` único en `Transaction`.
- Reintento con misma key → devuelve respuesta original (no duplica).

### 3.4. 3-D Secure (3DS 2.x)
| Concepto | Qué simular |
|----------|-------------|
| **Three domains** | Issuer / Acquirer / Schemes (Visa/MC) |
| **Frictionless** | `eci=05`, `cavv=...`, `authentication_type=01` |
| **Challenge** | `eci=05`, `authentication_type=02` (OTP/app) |
| **Attempted not authenticated** | `eci=06` |
| **Liability Shift** | Si `eci=05` + fraude posterior → emisor asume pérdida |
| **Campos a devolver** | `eci`, `cavv`/`AAV`, `ds_trans_id`, `three_ds_version`, `authentication_type` |

### 3.5. Webhooks / Callbacks Async
- **Eventos**: `transaction.approved`, `transaction.rejected`, `token.created`.
- **Payload**: JSON con `event_type`, `data`, `timestamp`, `signature` (HMAC-SHA256).
- **Retry policy**: Exponential backoff (1s, 2s, 4s, 8s... max 3-5 intentos).
- **Idempotencia receptor**: usar `event_id` único.

---

## 4. Mock Server Configurable (Objetivo Final)

### 4.1. Variables de Entorno (Config Inicial)
```env
# Latencia
MOCK_LATENCY_MS=100
MOCK_LATENCY_JITTER_MS=50

# Errores aleatorios
MOCK_ERROR_RATE=0.1
MOCK_ERROR_CODES=500,502,503,504

# Webhooks
MOCK_WEBHOOK_ENABLED=true
MOCK_WEBHOOK_URL=https://mi-ngrok.app/webhook
MOCK_WEBHOOK_SECRET=supersecret
MOCK_WEBHOOK_RETRY_ATTEMPTS=3
MOCK_WEBHOOK_RETRY_DELAY_MS=1000

# 3DS Simulado
MOCK_3DS_ENABLED=true
MOCK_3DS_FRICTIONLESS_RATE=0.7
MOCK_3DS_CHALLENGE_RATE=0.2

# Admin API
MOCK_ADMIN_TOKEN=dev-token-123
```

### 4.2. Middlewares Inyectables
| Middleware | Qué hace |
|------------|----------|
| `mockLatencyMiddleware` | `setTimeout(next, latency + jitter)` |
| `mockErrorMiddleware` | `Math.random() < errorRate` → responde 5xx aleatorio |
| `mockResponseMiddleware` | Inyecta `_mock: { latencyInjected, timestamp }` en respuesta |

### 4.3. Admin API Runtime (Sin Redeploy)
```
GET    /admin/mock/config          → Ver config actual
PATCH  /admin/mock/config          → Cambiar latencia, error rate, etc.
POST   /admin/mock/config/reset    → Volver a defaults
Header: X-Mock-Admin-Token: <token>
```

### 4.4. Webhook Simulator
```typescript
// En updateTransactionStatus.ts (o job queue)
async function sendWebhook(event: WebhookEvent) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': hmac(secret, payload) },
        body: JSON.stringify(event)
      });
      return; // success
    } catch {
      if (attempt === maxRetries) logError();
      await delay(retryDelayMs * attempt);
    }
  }
}
```

### 4.5. 3DS en Respuestas
```json
// POST /token o /transactions respuesta extendida
{
  "id": "tok_...",
  "three_ds": {
    "eci": "05",
    "cavv": "Ym9va21vY2tfY2F2dl9iYXNlNjQ=",
    "ds_trans_id": "a1b2-c3d4...",
    "authentication_type": "01",
    "version": "2.2.0"
  }
}
```

---

## 5. Roadmap de Aprendizaje (Paso a Paso)

| Fase | Foco | Entregable |
|------|------|------------|
| **1. Persistencia Base** | Transacciones, índices, migraciones, raw SQL | `TransactionService` robusto con `$transaction` |
| **2. Concurrencia** | Optimistic locking, race conditions | Test de doble cargo simultáneo |
| **3. Migraciones Seguras** | Add column not-null, backfill, rollback | Migración `add_three_ds_fields` |
| **4. Testing Real** | Testcontainers, seeds, factories | Suite `transaction.integration.test.ts` |
| **5. Mock Configurable** | Middlewares, admin API, env vars | `MOCK_*` vars funcionando |
| **6. Webhooks** | Retry, signature, idempotencia | Webhook receiver local (ngrok) que loggea |
| **7. 3DS Simulado** | Estados, liability shift, challenge flow | Parámetros 3DS en token + transacción |
| **8. Observabilidad** | Logs estructurados, métricas latencia | `pino` + `prom-client` opcional |

---

## 6. Decisiones Técnicas Registradas

| Decisión | Fecha | Razón |
|----------|-------|-------|
| **Node/TS + Prisma + Postgres** | 2025-07-12 | Stack moderno, type-safe, SQL real, buena curva aprendizaje |
| **No Stripe/Adyen en mock** | 2025-07-12 | Objetivo = aprender persistencia + simulador, no integración real |
| **Config por env + Admin API runtime** | 2025-07-12 | Cambiar comportamiento sin rebuild/deploy |
| **3DS simulado (no real)** | 2025-07-12 | Suficiente para testear integración frontend/backoffice |
| **Webhooks con retry/backoff** | 2025-07-12 | Comportamiento realista de PSPs |

---

## 7. Recursos de Referencia

- **Prisma Docs**: https://www.prisma.io/docs
- **PostgreSQL Explicit Locking**: https://www.postgresql.org/docs/current/explicit-locking.html
- **3DS 2.2 Spec (EMVCo)**: https://www.emvco.com/specifications/3-d-secure/
- **Webhooks Best Practices**: https://github.com/stripe/stripe-webhooks-best-practices
- **Idempotency Keys**: https://stripe.com/docs/api/idempotent_requests
- **Testcontainers Node**: https://node.testcontainers.org/

---

## 8. Próximos Pasos Inmediatos (Para Siguiente Sesión)

1. **Revisar `TransactionService.createTransaction`** → envolver en `prisma.$transaction` multi-operación.
2. **Añadir `idempotency_key` a `Transaction` model** + índice único.
3. **Crear migración** `add_idempotency_key_and_three_ds_fields`.
4. **Implementar `mockLatencyMiddleware` y `mockErrorMiddleware`** y registrar en `server.ts`.
5. **Probar con `curl`** variando `MOCK_LATENCY_MS` y `MOCK_ERROR_RATE`.

---

> **Nota**: Este documento evoluciona. Cada sesión añade decisiones, dudas resueltas y código de referencia.