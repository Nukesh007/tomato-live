// Grounded support. Facts always come from the get_order tool; an LLM (optional) only words them.
const { load, view, assertCanSee } = require('./orders');

function classify(o) {
  const mins = (t) => (t ? (Date.now() - +t) / 60000 : 0);
  if (o.status === 'CANCELLED') return 'CANCELLED';
  if (o.status === 'DELIVERED') return 'NOT_DELAYED';
  if (o.status === 'PLACED' && o.paid !== '1' && mins(o.at_PLACED) > 2) return 'PAYMENT_PENDING';
  if (o.status === 'PLACED' && mins(o.at_PLACED) > 5) return 'RESTAURANT_NOT_ACCEPTING';
  if (o.status === 'ACCEPTED' && mins(o.at_ACCEPTED) > 15) return 'RESTAURANT_PREP';
  if (o.status === 'READY' && !o.rider_id && mins(o.at_READY) > 2) return 'NO_RIDER_AVAILABLE';
  if (o.status === 'READY' && mins(o.at_READY) > 10) return 'RIDER_DELAYED_TO_PICKUP';
  if (o.status === 'PICKED_UP' && mins(o.at_PICKED_UP) > 25) return 'DELIVERY_TRANSIT';
  return 'NOT_DELAYED';
}

const reasons = {
  NOT_DELAYED: 'It is not flagged as delayed.',
  CANCELLED: 'The order was cancelled.',
  PAYMENT_PENDING: 'We have not received the payment confirmation yet.',
  RESTAURANT_NOT_ACCEPTING: 'The restaurant has not accepted it yet.',
  RESTAURANT_PREP: 'The restaurant is taking longer to prepare it.',
  NO_RIDER_AVAILABLE: 'We are still looking for a free rider.',
  RIDER_DELAYED_TO_PICKUP: 'The rider has not picked it up yet.',
  DELIVERY_TRANSIT: 'The trip to you is taking longer than usual.',
};

async function getOrder(orderId, user) {
  const raw = await load(orderId);
  assertCanSee(raw, user);
  const o = await view(raw);
  return { order_id: o.id, status: o.status, eta_minutes: o.eta_minutes, rider_assigned: !!o.rider, delay_reason: classify(raw) };
}

const template = (f) => `Order ${f.order_id} is ${f.status}. ${reasons[f.delay_reason]}` +
  (f.eta_minutes ? ` Estimated arrival in about ${f.eta_minutes} minutes.` : '');

// Any OpenAI-compatible chat API with tool calling.
async function llm(question, orderId, user) {
  const { LLM_API_URL, LLM_API_KEY, LLM_MODEL } = process.env;
  const messages = [
    { role: 'system', content: 'You are food delivery support. Call get_order, then answer only from its result. Never guess a status.' },
    { role: 'user', content: question },
  ];
  const tools = [{ type: 'function', function: { name: 'get_order', description: 'Real data for the current order', parameters: { type: 'object', properties: {} } } }];
  const chat = async (tool_choice) => {
    const res = await fetch(LLM_API_URL, {
      method: 'POST', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${LLM_API_KEY}` },
      body: JSON.stringify({ model: LLM_MODEL, messages, tools, tool_choice }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}`);
    return (await res.json()).choices[0].message;
  };
  const first = await chat({ type: 'function', function: { name: 'get_order' } });
  const call = first.tool_calls[0];
  const facts = await getOrder(orderId, user); // the order id comes from us, never from the model
  messages.push(first, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(facts) });
  const answer = (await chat('none')).content;
  // Guard: reject an answer that names any status other than the real one.
  const wrong = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
    .some((s) => s !== facts.status && new RegExp(`\\b${s.replace('_', '[ _]')}\\b`, 'i').test(answer));
  if (!answer || wrong) throw new Error('ungrounded answer');
  return answer;
}

async function ask(question, orderId, user) {
  const facts = await getOrder(orderId, user);
  let answer = template(facts), source = 'rules';
  if (process.env.LLM_API_KEY) {
    try { answer = await llm(question, orderId, user); source = 'llm'; }
    catch (e) { console.error('support', e.message); }
  }
  return { answer, source, tool_calls: ['get_order'], facts };
}

module.exports = { ask, classify };
