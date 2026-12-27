# Walkthrough notes

**How do you prevent double assignment?**
Offer and accept are Lua scripts (`src/store.js`). Redis runs one script at a time, so check-then-write cannot interleave. An order holds at most one `offer_id`. Accept succeeds only if that id and rider still match and it has not expired.

**How is capacity protected?**
The offer itself does `load += 1`, so a pending offer reserves a slot. Expiry, cancel and delivery give it back.

**Rider accepts after the timeout?**
The script compares `offer_exp` with now and returns 409 OFFER_EXPIRED, even if the worker has not cleaned up yet. The worker then releases the slot, adds the rider to the order's "tried" set and offers the next nearest. When everyone free has been tried, a new round starts.

**What is the queue?**
Sorted set `q:dispatch`, score = next time to look at the order. The API only adds to it. The worker polls every 200 ms. The job is removed only when the order is assigned or closed, so a crash loses nothing. Running two workers is safe because the script is idempotent.

**How do location writes scale?**
A ping is one pipeline: GEOADD (overwrites, no history), ZADD last-seen, read active orders. 50,000 riders every 5 s would be 10,000 pings/s. Next steps: more API instances (pub/sub already fans out SSE), then shard Redis by city. The Lua scripts build key names at runtime, so Redis Cluster would need hash tags.

**Offline riders:** a sweep every 5 s removes riders silent for 60 s; dispatch also checks last-seen.

**Idempotency:** create-order writes the key and the order in one script. Same key and body returns the same order; different body is 409. Payment event ids are stored in a set.

**ETA:** straight-line distance at 25 km/h, plus remaining prep time (10 min assumed). Not road routing.

**AI grounding:** the server picks the order, checks ownership, and the tool returns real data. An LLM answer naming another status is discarded.
