# Tomato Live – System Architecture

## 1. Overview

Tomato Live is a Node.js backend for food order dispatch and live delivery tracking. It uses Redis-compatible Valkey as its primary data store and coordinates asynchronous rider assignment.

## 2. Technology Stack

- Runtime: Node.js
- API Framework: Express.js
- Data Store: Redis / Valkey
- Authentication: JWT
- API Documentation: OpenAPI and Swagger UI
- Realtime Updates: Server-Sent Events (SSE)
- Deployment: Render

## 3. Main Components

### API Server
Handles authentication, order creation, order status updates, rider location updates, offer acceptance, payment webhooks and support requests.

### Redis Store
Stores order information, idempotency keys, rider locations, rider capacity, dispatch queues, offers and payment event records.

### Dispatch Worker
Processes ready orders asynchronously. It searches for nearby available riders, creates time-limited offers and retries dispatch when no rider is available.

### Realtime Tracking
Uses Redis Pub/Sub and Server-Sent Events to publish order and rider-location updates to authorized customers.

### Support Module
Provides order-aware support responses using actual order information and operational delay reasons. An optional LLM integration can be configured.

## 4. Order Dispatch Flow

1. Customer creates an order using an idempotency key.
2. Payment webhook is verified and processed.
3. Restaurant marks the order as READY.
4. The order enters the Redis dispatch queue.
5. Dispatch worker searches for nearby available riders.
6. An offer reserves rider capacity for a limited time.
7. Rider accepts the offer.
8. Atomic Redis operations prevent duplicate assignment and capacity over-allocation.

## 5. Order State Machine

PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED

Cancellation is handled through the order transition logic.

## 6. Concurrency and Reliability

- Idempotent order creation prevents duplicate orders.
- Redis Lua scripts provide atomic operations for race-sensitive dispatch and acceptance.
- Offer expiration allows reassignment when a rider does not accept in time.
- Rider availability is based on recent location updates.
- Payment webhook signatures are verified before processing.
- Duplicate payment events are handled idempotently.

## 7. API Documentation

Swagger UI is available at `/docs`.

Health check: `/health`

## 8. Deployment

The application is deployed on Render using `render.yaml`, which defines the Node.js web service and Redis-compatible Key Value service.
