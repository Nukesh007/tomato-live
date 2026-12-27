// 100 moving riders, 200 orders. Checks for double assignment and over-capacity.
const { api, readyOrder } = require('./client');
const near = { lat: 12.9716, lng: 77.5946 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const { body: a } = await api('POST', '/api/eval/actors', { body: { riders: 100, restaurants: 20, customers: 50, near, rider_capacity: 2 } });
  const ping = (r) => api('POST', `/api/riders/${r.id}/location`, {
    token: r.token, body: { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 },
  });
  await Promise.all(a.riders.map(ping));
  const moving = setInterval(() => a.riders.forEach((r) => ping(r).catch(() => {})), 5000);
  const orders = [];
  for (let i = 0; i < 200; i += 20)
    orders.push(...await Promise.all(Array.from({ length: 20 }, (_, j) => readyOrder(a.customers[(i + j) % 50], a.restaurants[(i + j) % 20], near))));
  console.log('created', orders.length);

  const assigned = new Map(), load = new Map();
  let doubles = 0, over = 0;
  const deadline = Date.now() + 90000;
  while (assigned.size < orders.length && Date.now() < deadline) {
    await Promise.all(a.riders.map(async (r) => {
      const { body } = await api('GET', `/api/riders/${r.id}/offers`, { token: r.token });
      for (const o of body.offers) {
        const res = await api('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, { token: r.token });
        if (res.status !== 200) continue;
        if (assigned.has(o.order_id)) doubles++;
        assigned.set(o.order_id, r);
        load.set(r.id, (load.get(r.id) || 0) + 1);
        if (load.get(r.id) > 2) over++;
        // finish the delivery shortly after, which frees the slot
        setTimeout(async () => {
          load.set(r.id, load.get(r.id) - 1);
          for (const status of ['PICKED_UP', 'DELIVERED'])
            await api('POST', `/api/orders/${o.order_id}/status`, { token: r.token, body: { status } });
        }, 3000);
      }
    }));
    await sleep(300);
  }
  clearInterval(moving);
  console.log({ assigned: assigned.size, double_assignments: doubles, over_capacity: over });
  await sleep(4000);
  process.exit(doubles || over || assigned.size < orders.length ? 1 : 0);
})();
