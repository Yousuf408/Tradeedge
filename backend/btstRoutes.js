/* ============================================================
   btstRoutes.js — BTST Engine (T-2+ DB-Cache, Live T-1 Updates, Sector Rank & 52w Low Ignore)
   ============================================================ */

import express from 'express';
import { placeOrder } from './brokers/kotak/Kotak_Orders.js';
import YahooFinance from 'yahoo-finance2';

const yahooFinance = new YahooFinance();
const activeTraders = new Map();
const btstPositions = new Map(); 

const getIST = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000);
const todayIST = () => getIST().toISOString().split('T')[0];
const pkey = (userId, token) => `${userId}|${token}`;

async function savePos(db, p) {
  try {
    await db.query(
      `INSERT INTO auto_positions
         (date, token, user_id, sym, qty, entry, sl, stage, peak, status, exit_price, exit_reason, entry_at, exit_at, updated_at, side, strategy, sector_name, sector_rank)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),$15,$16,$17,$18)
       ON CONFLICT (date, token, user_id, strategy) DO UPDATE SET
         sl=EXCLUDED.sl, stage=EXCLUDED.stage, peak=EXCLUDED.peak,
         status=EXCLUDED.status, exit_price=EXCLUDED.exit_price,
         exit_reason=EXCLUDED.exit_reason, exit_at=EXCLUDED.exit_at, updated_at=NOW(), side=EXCLUDED.side`,
      [p.entryDate, p.token, p.userId, p.sym, p.qty, p.entry, p.sl, p.stage, p.entry,
       p.status, p.exitPrice, p.reason, p.entryAt, p.exitAt, p.side || 'BUY', 'BTST', p.sectorName || null, p.sectorRank || null]
    );
  } catch (e) { console.error('BTST DB Save Error:', e.message); }
}

export function registerBtstRoutes(app, db, getSectorRanks) {
  const router = express.Router();

  router.get('/scan', async (req, res) => {
    try {
      const date = req.query.date;
      const strategyId = req.query.strategy || 'momentum';
      const forceRefresh = req.query.force === 'true';

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ success: false, error: 'date required' });
      }

      const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
      const todayStr = istNow.toISOString().slice(0, 10);

      // Calculate Previous Working Day (T-1) in IST
      const yestDate = new Date(istNow);
      yestDate.setDate(yestDate.getDate() - 1);
      while (yestDate.getDay() === 0 || yestDate.getDay() === 6) {
        yestDate.setDate(yestDate.getDate() - 1);
      }
      const yesterdayStr = yestDate.toISOString().slice(0, 10);

      // =========================================================================
      // DB-FIRST CACHE CHECK: Only for dates strictly older than Yesterday (T-2+)
      // =========================================================================
      if (date < yesterdayStr && !forceRefresh) {
        const cachedResult = await db.query(
          `SELECT *, sector_name AS sector FROM btst_setups 
           WHERE scan_date = $1 
           ORDER BY 
             CASE 
               WHEN is_breakout = 'Yes' THEN 0 
               WHEN is_breakout = 'False Break' THEN 1 
               WHEN is_breakout = 'No' THEN 2 
               ELSE 3 
             END ASC, 
             change_pct DESC NULLS LAST`,
          [date]
        );

        if (cachedResult.rows.length > 0) {
          console.log(`[BTST Cache Hit] Serving ${date} data directly from btst_setups table.`);
          return res.json({
            success: true,
            source: 'database',
            date,
            isLive: false,
            scanMs: 0,
            count: cachedResult.rows.length,
            data: cachedResult.rows
          });
        }
      }

      // =========================================================================
      // FRESH SCAN PIPELINE (For Today, Yesterday T-1 live breakouts, or Force)
      // =========================================================================
      const sql = `
        WITH daily_data AS (
          SELECT sym, date, MAX(token) AS token, MAX(day_open) AS open, MAX(day_high) AS high, MIN(day_low) AS low, MAX(day_close) AS close,
            LEAD(date) OVER (PARTITION BY sym ORDER BY date) AS next_date,
            LEAD(MAX(day_open)) OVER (PARTITION BY sym ORDER BY date) AS next_open,
            LEAD(MAX(day_close)) OVER (PARTITION BY sym ORDER BY date) AS next_close,
            LEAD(MAX(day_high), 2) OVER (PARTITION BY sym ORDER BY date) AS next2_high
          FROM strategy_bs_snapshot
          WHERE day_high IS NOT NULL AND day_low IS NOT NULL AND strategy_id = $2
            AND date BETWEEN ($1::date - 15) AND ($1::date + 3)
          GROUP BY sym, date
        )
        SELECT t.sym, t.token, 
          m.date AS mother_date, m.high AS mother_high, m.low AS mother_low,
          t.high AS inside_high, t.low AS inside_low, (t.date - m.date) AS days_inside,
          t.next_open, t.next_close,
          CASE WHEN t.next_close > m.high THEN ROUND(((t.next_close - m.high) / NULLIF(m.high, 0)) * 100, 2) ELSE NULL END AS change_pct,
          CASE WHEN t.next_close > m.high THEN ROUND(((t.next2_high - m.high) / NULLIF(m.high, 0)) * 100, 2) ELSE NULL END AS t1_pct,
          bt.breakout_ts, bt.breakout_time_ist, bt.breakout_rvol,
          CASE 
            WHEN bt.breakout_ts IS NOT NULL AND t.next_close IS NOT NULL AND t.next_close < m.high THEN 'False Break'
            WHEN bt.breakout_ts IS NOT NULL THEN 'Yes' 
            ELSE 'No' 
          END AS is_breakout,
          t.next_date::text AS breakout_date
        FROM daily_data t
        CROSS JOIN LATERAL (
          SELECT d.date, d.high, d.low FROM daily_data d
          WHERE d.sym = t.sym AND d.date < t.date
            AND d.high >= (SELECT MAX(high) FROM daily_data c WHERE c.sym = t.sym AND c.date > d.date AND c.date <= t.date)
            AND d.low  <= (SELECT MIN(low)  FROM daily_data c WHERE c.sym = t.sym AND c.date > d.date AND c.date <= t.date)
          ORDER BY d.date DESC LIMIT 1
        ) m
        LEFT JOIN LATERAL (
          SELECT u.ts AS breakout_ts, to_char(u.ts AT TIME ZONE 'Asia/Kolkata', 'HH24:MI:SS') AS breakout_time_ist,
            (SELECT r.rvol FROM UNNEST(s.ws_1min_ts, s.ws_1min_rvol) AS r(ts, rvol)
             WHERE r.ts >= u.ts - INTERVAL '4 minutes' AND r.ts <= u.ts ORDER BY r.ts DESC LIMIT 1) AS breakout_rvol
          FROM strategy_bs_snapshot s, UNNEST(s.ws_5min_close, s.ws_5min_ts) AS u(close_val, ts)
          WHERE s.sym = t.sym AND s.strategy_id = $2 AND s.date = t.next_date AND u.close_val > m.high
          ORDER BY u.ts ASC LIMIT 1
        ) bt ON TRUE
        WHERE t.date = $1::date 
        ORDER BY 
          CASE WHEN bt.breakout_ts IS NOT NULL THEN 0 ELSE 1 END ASC,
          change_pct DESC NULLS LAST;
      `;

      const t0 = Date.now();
      const { rows } = await db.query(sql, [date, strategyId]);
      
      const sectorMap = app.getSectorByToken ? app.getSectorByToken() : {};
      const ranks = getSectorRanks();

      const data = await Promise.all(rows.map(async (r) => {
        const sector = sectorMap[r.token] || 'MISC';
        const rank = ranks[sector] || null;
        
        let w52High = null;
        let w52Low = null;
        try {
          const querySymbol = r.sym.endsWith('.NS') ? r.sym : `${r.sym}.NS`;
          const quote = await yahooFinance.quote(querySymbol);
          w52High = quote?.fiftyTwoWeekHigh ?? null;
          w52Low = quote?.fiftyTwoWeekLow ?? null;
        } catch (err) {
          console.error(`Yahoo 52w error for ${r.sym}:`, err.message);
        }

        // Check if Day Open (next_open) is within 10% above 52-week low -> mark 'Ignore'
        let finalStatus = r.is_breakout;
        const dayOpen = r.next_open != null ? Number(r.next_open) : null;
        if (w52Low != null && dayOpen != null && dayOpen <= Number(w52Low) * 1.10) {
          finalStatus = 'Ignore';
        }
        
        return { 
          ...r, 
          is_breakout: finalStatus,
          sector, 
          sector_rank: rank,
          "52_week_high": w52High, 
          "52_week_low": w52Low    
        };
      }));

      // SAVE TO DB (Updates live breakouts, Ignore/False Break statuses, RVOL, change_pct, and sector_rank cleanly)
      if (data.length > 0) {
        const values = [];
        const placeholders = data.map((d, i) => {
           const idx = i * 19; 
           values.push(
             date, d.token, d.sym, d.mother_date, d.mother_high, d.mother_low, 
             d.inside_high, d.inside_low, d.days_inside, d.change_pct, d.t1_pct, 
             d.breakout_ts, d.breakout_time_ist, d.breakout_rvol, d.is_breakout, 
             d.sector, d.sector_rank,
             d["52_week_high"], d["52_week_low"]
           );
           return `($${idx+1}::date, $${idx+2}, $${idx+3}, $${idx+4}::date, $${idx+5}::numeric, $${idx+6}::numeric, $${idx+7}::numeric, $${idx+8}::numeric, $${idx+9}::integer, $${idx+10}::numeric, $${idx+11}::numeric, $${idx+12}::timestamptz, $${idx+13}, $${idx+14}::numeric, $${idx+15}, $${idx+16}, $${idx+17}::integer, $${idx+18}::numeric, $${idx+19}::numeric)`;
        }).join(',');
        
        await db.query(`
          INSERT INTO btst_setups 
            (scan_date, token, sym, mother_date, mother_high, mother_low, inside_high, inside_low, days_inside, change_pct, t1_pct, breakout_ts, breakout_time_ist, breakout_rvol, is_breakout, sector_name, sector_rank, "52_week_high", "52_week_low")
          VALUES ${placeholders}
          ON CONFLICT (scan_date, token) DO UPDATE SET
            is_breakout = EXCLUDED.is_breakout,
            change_pct = COALESCE(EXCLUDED.change_pct, btst_setups.change_pct),
            t1_pct = COALESCE(EXCLUDED.t1_pct, btst_setups.t1_pct),
            breakout_rvol = COALESCE(EXCLUDED.breakout_rvol, btst_setups.breakout_rvol),
            sector_name = COALESCE(EXCLUDED.sector_name, btst_setups.sector_name),
            sector_rank = COALESCE(EXCLUDED.sector_rank, btst_setups.sector_rank),
            breakout_ts = COALESCE(btst_setups.breakout_ts, EXCLUDED.breakout_ts),
            breakout_time_ist = COALESCE(btst_setups.breakout_time_ist, EXCLUDED.breakout_time_ist),
            "52_week_high" = COALESCE(btst_setups."52_week_high", EXCLUDED."52_week_high"),
            "52_week_low" = COALESCE(btst_setups."52_week_low", EXCLUDED."52_week_low")
        `, values);
      }

      res.json({ success: true, date, isLive: date === todayStr || date === yesterdayStr, scanMs: Date.now() - t0, count: data.length, data });
    } catch (err) {
      console.error('BTST Scan Error:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.post('/start', (req, res) => {
    const { userId, stocks, config } = req.body;
    if (!userId || !stocks) return res.status(400).json({ success: false, error: 'Invalid payload' });

    const list = stocks.map(s => ({
      sym: s.sym, token: String(s.token), mother_high: Number(s.mother_high), 
      sector: s.sector || 'MISC',
      state: 'WAITING',
      armed_high: null,
      triggered: false
    }));

    activeTraders.set(String(userId), { watchlist: list, config });
    res.json({ success: true, count: list.length });
  });

  router.post('/stop', (req, res) => {
    activeTraders.delete(String(req.body.userId));
    res.json({ success: true });
  });

  app.processBtst5mClose = (token, close, high) => {
    const tk = String(token);
    for (const [userId, data] of activeTraders.entries()) {
      const stock = data.watchlist.find(s => s.token === tk && !s.triggered);
      if (!stock) continue;

      if (close > stock.mother_high) {
        if (stock.state !== 'ARMED') {
           console.log(`⏳ [BTST] ${stock.sym} 5m closed above Mother High (₹${close} > ₹${stock.mother_high}). Armed at ₹${high}`);
        }
        stock.state = 'ARMED';
        stock.armed_high = high;
      } else {
        if (stock.state === 'ARMED') {
          console.log(`❌ [BTST] ${stock.sym} 5m closed below Mother High. Disarmed.`);
        }
        stock.state = 'WAITING';
        stock.armed_high = null;
      }
    }
  };

  app.processBtstTick = async (token, price) => {
    const tk = String(token);

    for (const [userId, data] of activeTraders.entries()) {
      const stock = data.watchlist.find(s => s.token === tk && !s.triggered);
      
      if (stock && stock.state === 'ARMED' && Number(price) > stock.armed_high) {
        stock.triggered = true;
        const config = data.config || {};
        
        let sectorName = 'MISC';
        let sectorRank = null;
        try {
          const ranks = getSectorRanks();
          sectorName = stock.sector || 'MISC'; 
          sectorRank = ranks[sectorName] || null;
        } catch (e) {
          console.error('Sector Rank error:', e.message);
        }

        const pos = {
          userId, token: tk, sym: stock.sym, qty: config.qty || 1,
          side: 'BUY',
          entry: +price.toFixed(2),
          sl: +(price * 0.98).toFixed(2),
          target: +(price * 1.04).toFixed(2),
          stage: 0, status: 'open', reason: null, exitPrice: null,
          entryAt: new Date().toISOString(), exitAt: null,
          entryDate: todayIST(),
          sectorName,
          sectorRank
        };

        btstPositions.set(pkey(userId, tk), pos);
        savePos(db, pos);

        if (config.tradeMode === 'REAL') {
          console.log(`💸 [BTST] REAL TRADE: Ordering ${stock.sym} @ ₹${price}`);
          placeOrder(userId, { sym: stock.sym, qty: pos.qty, side: 'BUY', price: 0, type: 'MKT', product: config.productType }).catch(e => console.error(e));
        } else {
          console.log(`📝 [BTST] PAPER TRADE: Bought ${pos.qty} x ${stock.sym} @ ₹${price} (SL: ${pos.sl} | Tgt: ${pos.target})`);
        }
      }
    }

    for (const [key, pos] of btstPositions.entries()) {
      if (pos.token !== tk || pos.status !== 'open') continue;

      if (pos.stage === 0 && price >= pos.target) {
        pos.stage = 1;
        pos.sl = pos.target;
        savePos(db, pos);
        console.log(`🤖 BTST ${pos.sym}: Target 4% hit → SL trailed to @${pos.sl}`);
      }

      if (price <= pos.sl) {
        pos.status = 'closed';
        pos.reason = pos.stage >= 1 ? 'TARGET_TRAIL' : 'SL';
        pos.exitPrice = +price.toFixed(2);
        pos.exitAt = new Date().toISOString();
        
        savePos(db, pos);
        btstPositions.delete(key);
        console.log(`🤖 BTST ${pos.sym}: Exited at ₹${price} (${pos.reason})`);
        
        const mode = activeTraders.get(pos.userId)?.config?.tradeMode;
        if (mode === 'REAL') {
           placeOrder(pos.userId, { sym: pos.sym, qty: pos.qty, side: 'SELL', price: 0, type: 'MKT', product: activeTraders.get(pos.userId).config.productType }).catch(e => console.error(e));
        }
      }
    }
  };

  app.use('/api/btst', router);
  console.log('🎯 BTST routes mounted with T-2+ DB-Cache, Live Updates & 52w-Low Ignore');
}
