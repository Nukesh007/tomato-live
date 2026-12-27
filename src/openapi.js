const route = (summary, body, params = []) => ({
  summary,
  security: [{ bearer: [] }],
  parameters: params,
  ...(body && { requestBody: { content: { 'application/json': { example: body } } } }),
  responses: { 200: { description: 'OK' }, 400: { description: '{ error: { code, message } }' } },
});
const p = (name, where = 'path') => ({ name, in: where, required: true, schema: { type: 'string' } });
const loc = { lat: 12.97, lng: 77.59 };

module.exports = {
  openapi: '3.0.0',
  info: { title: 'Tomato Live', version: '1.0.0' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } } },
  paths: {
    '/api/auth/register': { post: route('Register', { email: 'a@b.com', password: 'secret123', role: 'customer' }) },
    '/api/auth/login': { post: route('Login', { email: 'a@b.com', password: 'secret123' }) },
    '/api/orders': { post: route('Create order', { restaurant_id: 'rest_x', items: [{ name: 'Dosa', qty: 1, price: 120 }], drop: loc }, [p('Idempotency-Key', 'header')]) },
    '/api/orders/{id}': { get: route('Get order', null, [p('id')]) },
    '/api/orders/{id}/status': { post: route('Change status', { status: 'ACCEPTED' }, [p('id')]) },
    '/api/orders/{id}/track': { get: route('SSE tracking (?token= also works)', null, [p('id')]) },
    '/api/riders/{id}/location': { post: route('Location ping', loc, [p('id')]) },
    '/api/riders/{id}/offers': { get: route('Open offers', null, [p('id')]) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: route('Accept offer', null, [p('id'), p('offerId')]) },
    '/api/payments/webhook': { post: { ...route('Signed payment webhook', { id: 'evt_1', type: 'payment.succeeded', data: { order_id: 'ord_x', amount: 120 } }, [p('X-Signature', 'header')]), security: [] } },
    '/api/support/ask': { post: route('AI support', { order_id: 'ord_x', question: 'Where is my order?' }) },
    '/api/admin/delays': { get: route('Delay reasons for ops (admin)') },
    '/api/eval/actors': { post: { ...route('Test actors (EVAL_MODE=true)', { riders: 2, restaurants: 1, customers: 1, near: loc, rider_capacity: 2 }), security: [] } },
  },
};
