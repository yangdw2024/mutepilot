-- Atomic Reserve & Progressive Circuit Breaker (Micro-USD integer arithmetic)
-- KEYS[1]: daily budget key (hash: spent, reserved)
-- KEYS[2]: 5-minute burst key (integer micro-USD with 300s TTL)
-- KEYS[3]: reservation detail key (hash with TTL=120s for orphan recovery)
-- ARGV[1]: stage ('L1' | 'OCR' | 'RECONCILE' | 'MAIN_AGENT')
-- ARGV[2]: estimated_max_micro_usd
-- ARGV[3]: daily_limit_micro_usd
-- ARGV[4]: burst_5m_limit_micro_usd
-- ARGV[5]: reservation_id
-- ARGV[6]: daily_ttl_sec (e.g. 90000)

local stage = ARGV[1]
local est = tonumber(ARGV[2])
local daily_limit = tonumber(ARGV[3])
local burst_limit = tonumber(ARGV[4])
local res_id = ARGV[5]
local daily_ttl = tonumber(ARGV[6])

local spent = tonumber(redis.call('HGET', KEYS[1], 'spent') or '0')
local reserved = tonumber(redis.call('HGET', KEYS[1], 'reserved') or '0')
local burst = tonumber(redis.call('GET', KEYS[2]) or '0')

local projected_daily = spent + reserved + est
local ratio = 0
if daily_limit > 0 then
  ratio = (spent + reserved) / daily_limit
end

local level = 'GREEN'
if (spent + reserved) >= daily_limit or burst >= burst_limit then
  level = 'RED'
elseif ratio >= 0.90 then
  level = 'ORANGE'
elseif ratio >= 0.70 then
  level = 'YELLOW'
end

local allowed = 1
if level == 'RED' then
  allowed = 0
elseif level == 'ORANGE' and (stage == 'OCR' or stage == 'RECONCILE') then
  allowed = 0
elseif level == 'YELLOW' and stage == 'OCR' then
  allowed = 0
elseif projected_daily > daily_limit and stage ~= 'L1' then
  allowed = 0
  level = 'RED'
end

if allowed == 1 then
  redis.call('HINCRBY', KEYS[1], 'reserved', est)
  redis.call('EXPIRE', KEYS[1], daily_ttl)
  redis.call('INCRBY', KEYS[2], est)
  if redis.call('TTL', KEYS[2]) < 0 then
    redis.call('EXPIRE', KEYS[2], 300)
  end
  redis.call('HSET', KEYS[3], 'reserved', est, 'settled', 0, 'daily_key', KEYS[1], 'burst_key', KEYS[2])
  redis.call('EXPIRE', KEYS[3], 120)
end

return { allowed, level, tostring(spent + reserved) }
