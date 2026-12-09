-- Idempotent Settle (Refund unused reservation or charge delta)
-- KEYS[1]: daily budget key
-- KEYS[2]: 5-minute burst key
-- KEYS[3]: reservation detail key
-- ARGV[1]: actual_micro_usd

local actual = tonumber(ARGV[1])
local exists = redis.call('EXISTS', KEYS[3])
if exists == 0 then
  return { 0, 'MISSING_OR_EXPIRED' }
end

local settled = tonumber(redis.call('HGET', KEYS[3], 'settled') or '0')
if settled == 1 then
  return { 0, 'ALREADY_SETTLED' }
end

local reserved = tonumber(redis.call('HGET', KEYS[3], 'reserved') or '0')
local delta = actual - reserved

redis.call('HINCRBY', KEYS[1], 'reserved', -reserved)
redis.call('HINCRBY', KEYS[1], 'spent', actual)
redis.call('INCRBY', KEYS[2], delta)
redis.call('HSET', KEYS[3], 'settled', 1, 'actual', actual)
redis.call('EXPIRE', KEYS[3], 3600)

return { 1, tostring(delta) }
