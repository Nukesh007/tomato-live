# Tomato Live: order dispatch and live tracking backend

Node + Express + Redis. One deployable; the dispatch worker runs beside the API and is driven by a Redis queue.

## Run locally
    redis-server &
    npm install
    EVAL_MODE=true npm start          # docs at http://localhost:3000/docs
    npm test                          # second terminal, empty Redis
    npm run simulate                  # 200 orders, 100 moving riders

## Deploy (Render)
1. Push to a public GitHub repo.
2. Render > New > Blueprint > pick the repo. `render.yaml` creates the web service and Redis.
3. Check `https://<your-app>.onrender.com/health`.

Why not Vercel: serverless functions do not keep a background worker running, and they cut long SSE streams.
The free Render service sleeps when idle and free Redis is not persisted: open the URL before a demo, and use paid plans for real use.

## API notes
- Create order: `{ "restaurant_id", "items": [{ "name", "qty", "price" }], "drop": { "lat", "lng" } }` plus `Idempotency-Key`.
- Change status: `{ "status": "ACCEPTED" }`. ACCEPTED requires a successful payment.
- Restaurant registration needs `location: { lat, lng }`. Admin registration needs the `X-Admin-Secret` header.
- Tracking: SSE at `GET /api/orders/:id/track` (Bearer header, or `?token=`). Events: snapshot, payment, status, rider_assigned, location.
- Support: `{ "question", "order_id" }`. Without `LLM_API_KEY` it answers from rules using the same order tool.
- Signature: `X-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "t.rawBody")>`, 5 minute tolerance.

## Limits
No order batching or surge-aware assignment. Orders stay in Redis (no archive), and listing delays or finding a customer's latest order scans all orders.
