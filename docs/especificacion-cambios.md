# Especificación de Cambios: Mock PSP Configurable

> Documento técnico que consolida todas las decisiones de arquitectura, modelo de datos, flujos API y configuración de simulación acordadas en la sesión de trabajo.

---

## 1. Modelo de Datos (Prisma Schema)

### 1.1. Cambios en `prisma/schema.prisma`

```prisma
// --- ENUMS ---

enum PaymentType {
  CARD           // Tarjeta nueva (PAN, CVV, exp)
  CARD_TOKEN     // Tarjeta tokenizada (reuso de token guardado)
  BANK_TRANSFER  // Transferencia (SPEI, SEPA, PIX, etc.)
  BNPL           // Buy Now Pay Later (Klarna, Addi, Kueski)
}

enum TransactionStatus {
  PENDING
  AUTHORIZED     // Nuevo: autorizado, pendiente de captura
  CAPTURED       // Nuevo: capturado/liquidado
  APPROVED
  REJECTED
  REFUNDED       // Nuevo: reembolso total
  PARTIALLY_REFUNDED
  VOIDED         // Nuevo: anulación antes de captura
  FAILED         // Nuevo: error técnico
}

// --- MODELOS ---

model Customer {
  id          String   @id @default(uuid())
  email       String   @unique
  externalId  String?  @unique @map("external_id")  // ID del merchant (e-commerce)
  metadata    Json?    // Datos extensibles del merchant
  createdAt   DateTime @default(now())
  updatedAt   DateTime @updatedAt
  tokens      Token[]
  transactions Transaction[]

  @@map("customers")
}

model Token {
  id             String      @id @default(uuid())
  value          String      @unique           // "tok_test_<hex>"
  card_holder    String
  brand          String      // VISA, MASTERCARD
  last_four      String
  exp_month      String
  exp_year       String
  createdAt      DateTime    @default(now())

  // 3DS Simulado
  threeDS        ThreeDSResult?

  // Relaciones
  customerId     String
  customer       Customer    @relation(fields: [customerId], references: [id], onDelete: Cascade)
  paymentMethods PaymentMethod[]

  @@map("tokens")
}

model ThreeDSResult {
  id                String   @id @default(uuid())
  eci               String   // 05, 06, 07
  cavv              String   // Base64 cryptograma
  dsTransId         String   @unique @map("ds_trans_id")
  authenticationType String  @map("authentication_type") // 01, 02, 03, 04
  version           String   @default("2.2.0")
  tokenId           String   @unique @map("token_id")
  token             Token    @relation(fields: [tokenId], references: [id], onDelete: Cascade)

  @@map("three_ds_results")
}

model PaymentMethod {
  id            String      @id @default(uuid())
  type          PaymentType @default(CARD)
  installments  Int         @default(1)
  details       Json?       // Datos específicos por tipo (ver §1.3)

  // 3DS para este payment method (opcional, override de token)
  threeDS       ThreeDSResult?

  // Relaciones
  transactionId String      @unique @map("transaction_id")
  transaction   Transaction @relation(fields: [transactionId], references: [id], onDelete: Cascade)
  tokenId       String?     @map("token_id")
  token         Token?      @relation(fields: [tokenId], references: [id], onDelete: SetNull)

  @@map("payment_method")
}

model Transaction {
  id              String            @id @default(uuid())
  amount_in_cents Int               // Siempre en unidades menores (centavos/céntimos)
  currency        String            // ISO 4217: COP, USD, EUR, MXN, BRL, PEN
  reference       String            @unique // Idempotency key del merchant
  status          TransactionStatus @default(PENDING)
  failure_code    String?
  failure_message String?
  createdAt       DateTime          @default(now())
  updatedAt       DateTime          @updatedAt

  // 3DS resultado de la transacción
  threeDS         ThreeDSResult?

  // Relaciones
  customerId      String
  customer        Customer          @relation(fields: [customerId], references: [id])
  paymentMethod   PaymentMethod?

  @@index([customerId])
  @@index([status])
  @@index([reference])
  @@map("transactions")
}
```

### 1.2. Migraciones Requeridas

| Orden | Migración | Descripción |
|-------|-----------|-------------|
| 1 | `add_customer_model` | Crear `Customer`, añadir `customerId` a `Token` y `Transaction` |
| 2 | `expand_payment_type_enum` | Añadir `CARD_TOKEN`, `BANK_TRANSFER`, `BNPL` a `PaymentType` |
| 3 | `add_payment_method_details` | Añadir `details Json?` a `PaymentMethod` |
| 4 | `add_three_ds_models` | Crear `ThreeDSResult`, relaciones en `Token`, `PaymentMethod`, `Transaction` |
| 5 | `extend_transaction_status` | Añadir `AUTHORIZED`, `CAPTURED`, `REFUNDED`, `PARTIALLY_REFUNDED`, `VOIDED`, `FAILED` |
| 6 | `remove_customer_email_from_transaction` | Eliminar `customer_email` de `Transaction` (usar relación) |
| 7 | `add_idempotency_to_reference` | Documentar que `reference` actúa como idempotency key (ya es `@unique`) |

### 1.3. Estructura `PaymentMethod.details` por Tipo

| `type` | `details` (JSON) |
|--------|------------------|
| `CARD` | `{}` (datos en Token) |
| `CARD_TOKEN` | `{ "token_id": "tok_...", "last_four": "4242", "brand": "VISA" }` |
| `BANK_TRANSFER` | `{ "scheme": "SPEI\|SEPA\|PIX", "account_last4": "5678", "bank_name": "BBVA", "clabe": "0121800XXXXXXXXX" }` |
| `BNPL` | `{ "provider": "KLARNA\|ADDI\|KUESKI", "installments": 6, "authorization_token": "auth_xyz" }` |

---

## 2. Flujos API Principales

### 2.1. Customer Management (PSP)

```
POST   /api/v1/customers                    # Crear customer PSP
GET    /api/v1/customers/:id                # Obtener customer
GET    /api/v1/customers/:id/tokens         # Listar tokens guardados
GET    /api/v1/customers/:id/payment-methods # Listar métodos de pago
DELETE /api/v1/customers/:id                # Borrar customer + cascade tokens
```

**Request Body (Create Customer):**
```json
{
  "email": "juan@libros.com",
  "external_id": "usr_abc123",
  "metadata": { "source": "bookstore", "tier": "premium" }
}
```

**Response:**
```json
{
  "id": "cus_xyz789",
  "email": "juan@libros.com",
  "external_id": "usr_abc123",
  "metadata": { "source": "bookstore", "tier": "premium" },
  "created_at": "2025-07-18T10:30:00Z"
}
```

### 2.2. Tokenización (Existente + Mejoras)

```
POST /api/v1/token                          # Crear token (CARD)
```

**Request Body:**
```json
{
  "value": "4242424242424242",
  "cvc": "123",
  "exp_month": "12",
  "exp_year": "25",
  "card_holder": "Juan Perez",
  "customer_id": "cus_xyz789"               // Nuevo: opcional, para vincular
}
```

**Response (extendida con 3DS simulado):**
```json
{
  "id": "tok_abc123",
  "value": "tok_test_a1b2c3d4...",
  "card_holder": "Juan Perez",
  "brand": "VISA",
  "last_four": "4242",
  "exp_month": "12",
  "exp_year": "25",
  "created_at": "2025-07-18T10:30:00Z",
  "three_ds": {
    "eci": "05",
    "cavv": "Ym9va21vY2tfY2F2dl9iYXNlNjQ=",
    "ds_trans_id": "a1b2-c3d4...",
    "authentication_type": "01",
    "version": "2.2.0"
  }
}
```

### 2.3. Transacciones (Extendidas)

```
POST   /api/v1/transactions                 # Crear transacción
GET    /api/v1/transactions/:id             # Consultar estado
POST   /api/v1/transactions/:id/capture     # Nuevo: captura (AUTHORIZED → CAPTURED)
POST   /api/v1/transactions/:id/void        # Nuevo: anulación (PENDING/AUTHORIZED → VOIDED)
POST   /api/v1/transactions/:id/refund      # Nuevo: reembolso (CAPTURED → REFUNDED)
```

**Request Body (Create Transaction):**
```json
{
  "amount_in_cents": 50000,
  "currency": "COP",
  "customer_id": "cus_xyz789",
  "reference": "order_12345",
  "payment_method": {
    "type": "CARD_TOKEN",
    "installments": 1,
    "token": "tok_abc123",                    // Para CARD_TOKEN
    "details": {                              // Para BANK_TRANSFER, BNPL
      "token_id": "tok_abc123",
      "last_four": "4242",
      "brand": "VISA"
    }
  },
  "three_ds": {                               // Opcional: forzar challenge
    "challenge_indicator": "04"
  }
}
```

**Response (extendida):**
```json
{
  "id": "txn_789",
  "amount_in_cents": 50000,
  "currency": "COP",
  "customer_id": "cus_xyz789",
  "reference": "order_12345",
  "status": "PENDING",
  "payment_method": {
    "id": "pm_123",
    "type": "CARD_TOKEN",
    "installments": 1,
    "details": { "token_id": "tok_abc123", "last_four": "4242", "brand": "VISA" }
  },
  "three_ds": {
    "eci": "05",
    "cavv": "Ym9va21vY2tfY2F2dl9iYXNlNjQ=",
    "ds_trans_id": "a1b2-c3d4...",
    "authentication_type": "01",
    "version": "2.2.0"
  },
  "created_at": "2025-07-18T10:30:00Z",
  "updated_at": "2025-07-18T10:30:00Z",
  "_mock": { "latencyInjected": 150, "timestamp": "2025-07-18T10:30:00.150Z" }
}
```

### 2.4. Idempotencia

- **Clave**: `reference` (ya `@unique` en `Transaction`)
- **Comportamiento**: Reintento con mismo `reference` → devuelve transacción original (200/201), no crea duplicado
- **Header opcional**: `Idempotency-Key` → si se envía, valida contra `reference`

---

## 3. Simulación 3DS (Three-D Secure 2.x)

### 3.1. Configuración por Env Vars

```env
MOCK_3DS_ENABLED=true
MOCK_3DS_FRICTIONLESS_RATE=0.7    # 70% frictionless (eci=05, auth_type=01)
MOCK_3DS_CHALLENGE_RATE=0.2       # 20% challenge (eci=05, auth_type=02)
# 10% attempted not authenticated (eci=06, auth_type=03)
```

### 3.2. Lógica de Generación

```typescript
// En mock-config.ts
generate3DSResult(): ThreeDSResult | null {
  if (!config.threeDSEnabled) return null;
  
  const rand = Math.random();
  if (rand < config.threeDSFrictionlessRate) {
    return { eci: '05', authenticationType: '01' }; // Frictionless
  } else if (rand < config.threeDSFrictionlessRate + config.threeDSChallengeRate) {
    return { eci: '05', authenticationType: '02' }; // Challenge
  }
  return { eci: '06', authenticationType: '03' };   // Attempted
}
```

### 3.3. Campos en Respuestas

| Campo | Valores | Significado |
|-------|---------|-------------|
| `eci` | `05`, `06`, `07` | Electronic Commerce Indicator |
| `cavv` | Base64 | Cardholder Authentication Verification Value |
| `ds_trans_id` | UUID | Directory Server Transaction ID |
| `authentication_type` | `01`, `02`, `03`, `04` | 01=static, 02=OTP, 03=app, 04=biometric |
| `version` | `2.2.0` | 3DS Version |

### 3.4. Liability Shift Simulado

| `eci` | Fraude posterior | Quién asume pérdida |
|-------|------------------|---------------------|
| `05` | Sí | **Emisor** (liability shift) |
| `06` | Sí | **Comercio** (no autenticado) |
| `07` | Sí | **Comercio** (falló) |

---

## 4. Webhooks Simulados

### 4.1. Configuración

```env
MOCK_WEBHOOK_ENABLED=true
MOCK_WEBHOOK_URL=https://mi-ngrok.app/api/webhooks/psp
MOCK_WEBHOOK_SECRET=whsec_abc123
MOCK_WEBHOOK_RETRY_ATTEMPTS=3
MOCK_WEBHOOK_RETRY_DELAY_MS=1000
```

### 4.2. Eventos Soportados

| Evento | Cuándo se dispara | Payload clave |
|--------|-------------------|---------------|
| `customer.created` | POST /customers | `customer` |
| `token.created` | POST /token | `token`, `customer_id` |
| `payment_method.attached` | Transacción con método nuevo | `payment_method`, `customer_id` |
| `transaction.created` | POST /transactions | `transaction` |
| `transaction.approved` | Async (12s simulado) | `transaction`, `three_ds` |
| `transaction.rejected` | Async (12s simulado) | `transaction`, `failure_code`, `failure_message` |
| `transaction.refunded` | POST /refund | `transaction`, `refund_amount` |

### 4.3. Payload Estándar

```json
{
  "id": "evt_abc123",
  "type": "transaction.approved",
  "created_at": "2025-07-18T10:30:12Z",
  "data": {
    "object": { /* transaction completa */ }
  },
  "signature": "sha256=..."  // HMAC-SHA256(secret, payload)
}
```

### 4.4. Retry Policy

- Exponential backoff: 1s, 2s, 4s, 8s... (configurable)
- Max attempts: `MOCK_WEBHOOK_RETRY_ATTEMPTS` (default 3)
- Timeout: 10s por intento
- Log de intentos fallidos en consola

---

## 5. Mock Server Configurable (Runtime)

### 5.1. Variables de Entorno Completas

```env
# Servidor
PORT=3000

# Base de datos
POSTGRES_URL="postgresql://user:pass@localhost:5432/psp_mock"

# Latencia
MOCK_LATENCY_MS=100
MOCK_LATENCY_JITTER_MS=50

# Errores aleatorios
MOCK_ERROR_RATE=0.05
MOCK_ERROR_CODES=500,502,503,504

# Webhooks
MOCK_WEBHOOK_ENABLED=true
MOCK_WEBHOOK_URL=https://mi-ngrok.app/api/webhooks/psp
MOCK_WEBHOOK_SECRET=whsec_abc123
MOCK_WEBHOOK_RETRY_ATTEMPTS=3
MOCK_WEBHOOK_RETRY_DELAY_MS=1000

# 3DS
MOCK_3DS_ENABLED=true
MOCK_3DS_FRICTIONLESS_RATE=0.7
MOCK_3DS_CHALLENGE_RATE=0.2

# Admin API
MOCK_ADMIN_TOKEN=dev-admin-token-123
```

### 5.2. Middlewares Inyectables

| Middleware | Función |
|------------|---------|
| `mockLatencyMiddleware` | `setTimeout(next, latency + jitter)` |
| `mockErrorMiddleware` | `Math.random() < errorRate` → responde 5xx aleatorio |
| `mockResponseMiddleware` | Inyecta `_mock: { latencyInjected, timestamp }` en response |

### 5.3. Admin API Runtime (Sin Redeploy)

```
GET    /admin/mock/config                   # Ver config actual
PATCH  /admin/mock/config                   # Cambiar cualquier parámetro
POST   /admin/mock/config/reset             # Restaurar defaults
Header: X-Mock-Admin-Token: <MOCK_ADMIN_TOKEN>
```

**Ejemplo PATCH:**
```json
{
  "latencyMs": 500,
  "errorRate": 0.2,
  "threeDSEnabled": false,
  "webhookEnabled": true
}
```

---

## 6. Monedas y Manejo de Montos

### 6.1. Decimales por Moneda (ISO 4217)

```typescript
const DECIMALS: Record<string, number> = {
  COP: 0,    // Pesos colombianos (sin centavos)
  USD: 2,    // Dólares
  EUR: 2,    // Euros
  MXN: 2,    // Pesos mexicanos
  BRL: 2,    // Reales brasileños
  PEN: 2,    // Soles peruanos
};
```

### 6.2. Conversión

```typescript
function toMinorUnits(amount: number, currency: string): number {
  const d = DECIMALS[currency] ?? 2;
  return Math.round(amount * 10 ** d);
}

function fromMinorUnits(minor: number, currency: string): number {
  const d = DECIMALS[currency] ?? 2;
  return minor / 10 ** d;
}
```

### 6.3. Mínimos por Moneda (Validación DTO)

| Moneda | Mínimo (unidades menores) | Equivalente |
|--------|---------------------------|-------------|
| COP    | 1000                      | $1.000 COP |
| USD    | 100                       | $1.00 USD |
| EUR    | 100                       | €1.00 EUR |
| MXN    | 100                       | $1.00 MXN |

---

## 7. Integración E-Commerce (Libros) ↔ Mock PSP

### 7.1. Tablas en E-Commerce (Proyecto Separado)

```prisma
// Proyecto: bookstore
model User {
  id             String @id @default(cuid())
  email          String @unique
  name           String
  pspCustomerId  String? @unique @map("psp_customer_id")  // Referencia a mock PSP
  // direcciones, preferencias, etc.
}

model Order {
  id              String @id @default(cuid())
  userId          String
  user            User   @relation(fields: [userId], references: [id])
  pspTransactionId String? @unique @map("psp_transaction_id") // Referencia a mock PSP
  status          OrderStatus
  totalCents      Int
  currency        String
  items           OrderItem[]
}
```

### 7.2. Flujo de Checkout Completo

```
1. Usuario logueado en Bookstore (User.id = "usr_abc123")

2. Usuario va a "Métodos de pago" → Frontend llama:
   POST /api/v1/customers (Mock PSP)
   { external_id: "usr_abc123", email: "juan@libros.com" }
   → Guarda pspCustomerId = "cus_xyz789" en User

3. Usuario añade tarjeta:
   POST /api/v1/token (Mock PSP)
   { value: "4242...", cvc: "123", ..., customer_id: "cus_xyz789" }
   → Guarda token_id en UI

4. Checkout → Pago:
   POST /api/v1/transactions (Mock PSP)
   { 
     amount_in_cents: 50000,
     currency: "COP",
     customer_id: "cus_xyz789",
     reference: "order_999",
     payment_method: { type: "CARD_TOKEN", token: "tok_abc123" }
   }
   → Guarda pspTransactionId = "txn_789" en Order

5. Webhook Mock → Bookstore:
   POST /api/webhooks/psp
   { type: "transaction.approved", data: { object: { id: "txn_789", reference: "order_999" } } }
   → Bookstore actualiza Order.status = "PAID"
```

---

## 8. Testing y Validación

### 8.1. Casos de Prueba Clave

| Escenario | Qué Validar |
|-----------|-------------|
| Tokenización VISA/MC válida | Luhn + exp + 3DS frictionless |
| Tokenización tarjeta expirada | Error 400 "La tarjeta ha expirado" |
| Tokenización marca no soportada | Error 400 "Solo VISA y Mastercard" |
| Transacción CARD_TOKEN sin customer_id | Error 400 "customer_id requerido para CARD_TOKEN" |
| Transacción CARD_TOKEN token ajeno | Error 403 "Token no pertenece al customer" |
| Idempotencia: doble POST mismo reference | Segunda retorna 200 con misma transacción |
| Webhook retry: endpoint caído → recuperado | Reintentos con backoff, firma válida |
| 3DS challenge rate configurado | Distribución ~70/20/10 en 100 txns |
| Latencia inyectada + jitter | Response time ~ config ± jitter |
| Error rate 0.5 → ~50% respuestas 5xx | Distribución de códigos en MOCK_ERROR_CODES |

### 8.2. Herramientas de Test

- **Unit**: Vitest + Prisma `mockDeep`
- **Integración**: Testcontainers (PostgreSQL real) + `tsx test/*.test.ts`
- **E2E Mock**: `curl` scripts / Postman collection / `httpx` en CI
- **Load**: `k6` o `autocannon` contra `/admin/mock/config` dinámico

---

## 9. Roadmap de Implementación (Orden Sugerido)

| Fase | Tarea | Archivos Afectados |
|------|-------|-------------------|
| 1 | Migración `add_customer_model` | `schema.prisma`, `customer.service.ts`, `customer.routes.ts` |
| 2 | Migración `expand_payment_type` + `details` | `schema.prisma`, `transaction.service.ts`, DTOs |
| 3 | Migración `three_ds_models` | `schema.prisma`, `mock-config.ts`, `token.service.ts`, `transaction.service.ts` |
| 4 | Migración `extend_transaction_status` | `schema.prisma`, `updateTransactionStatus.ts`, webhooks |
| 5 | Middlewares mock + Admin API | `mock-middleware.ts`, `mock-config.ts`, `mock/routes.ts` |
| 6 | Webhook simulator | `updateTransactionStatus.ts`, `webhook.service.ts` |
| 7 | Currency utils + validaciones DTO | `currency.ts`, `create-transaction.dto.ts` |
| 8 | Tests integración + Testcontainers | `*.test.ts`, `docker-compose.test.yml` |
| 9 | Documentación OpenAPI (Swagger) | `routes.ts` (comentarios JSDoc) |
| 10 | Deploy config (Docker, env, healthcheck) | `Dockerfile`, `docker-compose.yml`, `health.route.ts` |

---

## 10. Decisiones Arquitectónicas Registradas

| ID | Decisión | Fecha | Razón |
|----|----------|-------|-------|
| ADR-001 | Stack Node/TS + Prisma + Postgres | 2025-07-12 | Type-safe, SQL real, buena curva aprendizaje |
| ADR-002 | Mock PSP propio (no Stripe test) | 2025-07-12 | Aprender persistencia + control total simulación |
| ADR-003 | Config por env + Admin API runtime | 2025-07-18 | Cambiar comportamiento sin rebuild/deploy |
| ADR-004 | 3DS simulado (no real) | 2025-07-18 | Suficiente para testear integración frontend/backoffice |
| ADR-005 | Webhooks con retry/backoff + HMAC | 2025-07-18 | Comportamiento realista de PSPs |
| ADR-006 | Customer propio en mock (PSP Customer) | 2025-07-18 | Simular vault, 3DS, webhooks como PSP real |
| ADR-007 | `amount_in_cents` Int + tabla decimales | 2025-07-18 | Cubre COP/USD/EUR, simple, migración futura a BigInt |
| ADR-008 | `reference` como idempotency key | 2025-07-18 | Ya único, estándar de facto (Stripe usa igual) |
| ADR-009 | `PaymentMethod.details` Json flexible | 2025-07-18 | Extensible sin migraciones por nuevo método |
| ADR-010 | Eliminar `customer_email` de Transaction | 2025-07-18 | Redundante con relación `customer` |

---

## 11. Referencias Rápidas

- **Prisma Schema**: `prisma/schema.prisma`
- **Config Mock**: `src/config/mock-config.ts`, `src/config/mock-middleware.ts`
- **Admin API**: `src/presentation/mock/routes.ts`
- **3DS Logic**: `src/config/mock-config.ts` → `generate3DSResult()`
- **Webhook Logic**: `src/config/updateTransactionStatus.ts`
- **Currency Utils**: `src/utils/currency.ts` (crear)
- **DTOs**: `src/domain/dtos/transaction/create-transaction.dto.ts`

---

> **Nota**: Este documento es la fuente de verdad para la implementación. Cada fase completada debe marcarse en el roadmap (§9) y cualquier cambio de decisión registrarse en §10.