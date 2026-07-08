require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
app.use(cors());
app.use(express.static('public'));

if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL in .env — copy .env.example to .env and fill it in.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }, // Railway requires SSL, but uses a self-signed cert chain
});

const httpServer = http.createServer(app);
const io = new Server(httpServer, { cors: { origin: '*' } });

// --- Live order push via WebSocket ---------------------------------------
// There's no LISTEN/NOTIFY trigger set up on the database (that would need
// a change in the main app's schema/migrations), so this approximates
// real-time by polling the DB server-side every 5s and only pushing orders
// that are newer than the last one we saw — clients get a push instead of
// having to poll themselves.
let lastSeenCreatedAt = null;

async function pollForNewOrders() {
  try {
    const params = lastSeenCreatedAt ? [lastSeenCreatedAt] : [new Date(0).toISOString()];
    const result = await pool.query(
      `
      SELECT
        o.id, u.email AS customer_email, b.name AS business_name,
        o.status, o."paymentStatus", o.total, o."createdAt"
      FROM public.orders o
      JOIN public.users u ON u.id = o."userId"
      JOIN public.businesses b ON b.id = o."businessId"
      WHERE o."createdAt" > $1
      ORDER BY o."createdAt" ASC
      LIMIT 50;
      `,
      [params[0]]
    );
    if (result.rows.length > 0) {
      lastSeenCreatedAt = result.rows[result.rows.length - 1].createdAt;
      io.emit('new-orders', result.rows);
    }
  } catch (err) {
    console.error('Live order poll failed:', err.message);
  }
}

io.on('connection', (socket) => {
  console.log('Dashboard client connected:', socket.id);
});

setInterval(pollForNewOrders, 5000);

// Simple connectivity test endpoint — hit this first to confirm the DB works.
app.get('/api/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT current_user, now()');
    res.json({ ok: true, ...result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Top-line summary numbers
app.get('/api/summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) AS total_users,
        COUNT(*) FILTER (WHERE "isActive" = true) AS active_users,
        COUNT(*) FILTER (WHERE "isActive" = false) AS inactive_users,
        COUNT(*) FILTER (WHERE "emailVerified" = true) AS verified_users,
        COUNT(*) FILTER (WHERE "emailVerified" = false) AS unverified_users,
        COUNT(*) FILTER (WHERE "deletedAt" IS NOT NULL) AS deleted_users,
        COUNT(*) FILTER (WHERE "createdAt" >= NOW() - INTERVAL '7 days') AS signups_last_7_days,
        COUNT(*) FILTER (WHERE "createdAt" >= NOW() - INTERVAL '30 days') AS signups_last_30_days
      FROM public.users
      WHERE "deletedAt" IS NULL;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Signups per day for the last N days (default 30)
app.get('/api/signups', async (req, res) => {
  const days = parseInt(req.query.days) || 30;
  try {
    const result = await pool.query(
      `
      SELECT
        TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day,
        COUNT(*) AS signups
      FROM public.users
      WHERE "createdAt" >= NOW() - ($1 || ' days')::interval
        AND "deletedAt" IS NULL
      GROUP BY 1
      ORDER BY 1 ASC;
      `,
      [days]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Breakdown by role
app.get('/api/roles', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT role, COUNT(*) AS count
      FROM public.users
      WHERE "deletedAt" IS NULL
      GROUP BY role
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Breakdown by auth provider
app.get('/api/providers', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT provider, COUNT(*) AS count
      FROM public.users
      WHERE "deletedAt" IS NULL
      GROUP BY provider
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Orders & revenue -------------------------------------------------

// Top-line order numbers
app.get('/api/orders-summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) AS total_orders,
        COUNT(*) FILTER (WHERE "createdAt" >= NOW() - INTERVAL '7 days') AS orders_last_7_days,
        COUNT(*) FILTER (WHERE "createdAt" >= NOW() - INTERVAL '30 days') AS orders_last_30_days,
        COALESCE(SUM(total), 0) AS total_order_value,
        COALESCE(AVG(total), 0) AS avg_order_value
      FROM public.orders;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Orders grouped by status (e.g. PENDING, CONFIRMED, DELIVERED, CANCELLED...)
app.get('/api/orders-by-status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT status, COUNT(*) AS count
      FROM public.orders
      GROUP BY status
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Top-line revenue numbers, based on actual paid payments (paidAt IS NOT NULL)
app.get('/api/revenue-summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COALESCE(SUM(amount) FILTER (WHERE "paidAt" IS NOT NULL), 0) AS total_revenue,
        COALESCE(SUM(amount) FILTER (WHERE "paidAt" >= NOW() - INTERVAL '7 days'), 0) AS revenue_last_7_days,
        COALESCE(SUM(amount) FILTER (WHERE "paidAt" >= NOW() - INTERVAL '30 days'), 0) AS revenue_last_30_days,
        COALESCE(SUM("platformFee") FILTER (WHERE "paidAt" IS NOT NULL), 0) AS total_platform_fee,
        COALESCE(SUM("vendorAmount") FILTER (WHERE "paidAt" IS NOT NULL), 0) AS total_vendor_amount
      FROM public.payments;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Daily revenue trend (based on paidAt), last N days
app.get('/api/revenue-trend', async (req, res) => {
  const days = parseInt(req.query.days) || 30;
  try {
    const result = await pool.query(
      `
      SELECT
        TO_CHAR(date_trunc('day', "paidAt"), 'YYYY-MM-DD') AS day,
        SUM(amount) AS revenue
      FROM public.payments
      WHERE "paidAt" >= NOW() - ($1 || ' days')::interval
      GROUP BY 1
      ORDER BY 1 ASC;
      `,
      [days]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Payments grouped by status (e.g. PENDING, COMPLETED, FAILED, REFUNDED...)
app.get('/api/payment-status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT status, COUNT(*) AS count
      FROM public.payments
      GROUP BY status
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Stats for an arbitrary date range (used by the Today/Yesterday/custom filter).
// from and to are ISO date strings (YYYY-MM-DD); "to" is treated as exclusive
// end-of-day, i.e. from <= x < to+1day, so passing the same date for both
// gives you "that whole day".
// Optional filters: businessId (kitchen) and status (order status) — both
// narrow the orders/order_value/revenue/payments_count numbers. Signups
// stays unfiltered since it's not tied to a kitchen or order status.
app.get('/api/range-stats', async (req, res) => {
  const { from, to, businessId, status } = req.query;
  if (!from || !to) {
    return res.status(400).json({ error: 'Both from and to query params are required (YYYY-MM-DD).' });
  }
  try {
    const params = [from, to];
    let orderFilter = '';
    if (businessId) {
      params.push(businessId);
      orderFilter += ` AND "businessId" = $${params.length}`;
    }
    if (status) {
      params.push(status);
      orderFilter += ` AND status = $${params.length}`;
    }

    // Revenue comes from payments, which don't have businessId/status directly,
    // so filter via a join back to orders when a filter is active.
    let revenueQuery, revenueParams;
    if (businessId || status) {
      const rparams = [from, to];
      let joinFilter = '';
      if (businessId) {
        rparams.push(businessId);
        joinFilter += ` AND o."businessId" = $${rparams.length}`;
      }
      if (status) {
        rparams.push(status);
        joinFilter += ` AND o.status = $${rparams.length}`;
      }
      revenueQuery = `
        SELECT COALESCE(SUM(p.amount), 0) AS revenue, COUNT(*) AS payments_count
        FROM public.payments p
        JOIN public.orders o ON o.id = p."orderId"
        WHERE p."paidAt" >= $1::date AND p."paidAt" < ($2::date + INTERVAL '1 day')${joinFilter};
      `;
      revenueParams = rparams;
    } else {
      revenueQuery = `
        SELECT COALESCE(SUM(amount), 0) AS revenue, COUNT(*) AS payments_count
        FROM public.payments
        WHERE "paidAt" >= $1::date AND "paidAt" < ($2::date + INTERVAL '1 day');
      `;
      revenueParams = [from, to];
    }

    const [signupsResult, ordersResult, revenueResult, dailyResult, signupDetailResult] = await Promise.all([
      pool.query(
        `SELECT COUNT(*) AS signups FROM public.users
         WHERE "createdAt" >= $1::date AND "createdAt" < ($2::date + INTERVAL '1 day') AND "deletedAt" IS NULL`,
        [from, to]
      ),
      pool.query(
        `SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS order_value
         FROM public.orders
         WHERE "createdAt" >= $1::date AND "createdAt" < ($2::date + INTERVAL '1 day')${orderFilter}`,
        params
      ),
      pool.query(revenueQuery, revenueParams),
      pool.query(
        `SELECT TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*) AS signups
         FROM public.users
         WHERE "createdAt" >= $1::date AND "createdAt" < ($2::date + INTERVAL '1 day') AND "deletedAt" IS NULL
         GROUP BY 1 ORDER BY 1 ASC`,
        [from, to]
      ),
      pool.query(
        `SELECT email, role, provider, "emailVerified", "createdAt"
         FROM public.users
         WHERE "createdAt" >= $1::date AND "createdAt" < ($2::date + INTERVAL '1 day') AND "deletedAt" IS NULL
         ORDER BY "createdAt" DESC
         LIMIT 100`,
        [from, to]
      ),
    ]);

    res.json({
      signups: signupsResult.rows[0].signups,
      orders: ordersResult.rows[0].orders,
      order_value: ordersResult.rows[0].order_value,
      revenue: revenueResult.rows[0].revenue,
      payments_count: revenueResult.rows[0].payments_count,
      dailySignups: dailyResult.rows,
      signupDetails: signupDetailResult.rows,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Chef Earnings -------------------------------------------------

app.get('/api/chef-earnings-summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COALESCE(SUM(amount), 0) AS total_payouts,
        COALESCE(SUM(amount) FILTER (WHERE "remittedAt" IS NOT NULL), 0) AS total_paid,
        COALESCE(SUM(amount) FILTER (WHERE "remittedAt" IS NULL), 0) AS total_pending,
        COUNT(*) FILTER (WHERE "remittedAt" IS NULL) AS pending_payout_count,
        COUNT(DISTINCT "businessId") AS chefs_with_payouts
      FROM public.chef_daily_payouts;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/chef-earnings-by-business', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT b.name AS business_name,
             COALESCE(SUM(p.amount), 0) AS total_earned,
             COALESCE(SUM(p.amount) FILTER (WHERE p."remittedAt" IS NULL), 0) AS pending_amount
      FROM public.chef_daily_payouts p
      JOIN public.businesses b ON b.id = p."businessId"
      GROUP BY b.name
      ORDER BY total_earned DESC
      LIMIT 10;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/payout-status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT status, COUNT(*) AS count, COALESCE(SUM(amount),0) AS amount
      FROM public.chef_daily_payouts
      GROUP BY status
      ORDER BY amount DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Meal Plans / MRR -------------------------------------------------

app.get('/api/meal-plans-summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) AS total_plans,
        COUNT(*) FILTER (WHERE status = 'ACTIVE') AS active_plans,
        COALESCE(SUM("currentSubscribers"), 0) AS total_subscribers,
        COALESCE(AVG(price), 0) AS avg_plan_price
      FROM public.meal_plans
      WHERE "deletedAt" IS NULL;
    `);
    const revenueResult = await pool.query(`
      SELECT
        COALESCE(SUM("amountPaid") FILTER (WHERE "paymentStatus" = 'PAID'), 0) AS total_subscription_revenue,
        COUNT(*) FILTER (WHERE status = 'ACTIVE') AS active_subscriptions
      FROM public.meal_plan_subscriptions;
    `);
    res.json({ ...result.rows[0], ...revenueResult.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/meal-plans-by-status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT status, COUNT(*) AS count
      FROM public.meal_plans
      WHERE "deletedAt" IS NULL
      GROUP BY status
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/subscriptions-by-status', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT status, COUNT(*) AS count
      FROM public.meal_plan_subscriptions
      GROUP BY status
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/top-meal-plans', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT mp.name, b.name AS business_name, mp."currentSubscribers", mp.price
      FROM public.meal_plans mp
      JOIN public.businesses b ON b.id = mp."businessId"
      WHERE mp."deletedAt" IS NULL
      ORDER BY mp."currentSubscribers" DESC
      LIMIT 10;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Cart Abandon -------------------------------------------------

app.get('/api/cart-abandon-summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(DISTINCT c.id) AS total_carts,
        COUNT(DISTINCT c.id) FILTER (WHERE ci.id IS NOT NULL) AS carts_with_items,
        COUNT(DISTINCT c.id) FILTER (
          WHERE ci.id IS NOT NULL AND c."updatedAt" < NOW() - INTERVAL '24 hours'
        ) AS abandoned_carts_24h
      FROM public.carts c
      LEFT JOIN public.cart_items ci ON ci."cartId" = c.id;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/cart-items-breakdown', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT "itemType", COUNT(*) AS count
      FROM public.cart_items
      GROUP BY "itemType"
      ORDER BY count DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Reviews -------------------------------------------------

app.get('/api/reviews-summary', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) AS total_reviews,
        COALESCE(AVG(rating), 0) AS avg_rating,
        COUNT(*) FILTER (WHERE "createdAt" >= NOW() - INTERVAL '30 days') AS reviews_last_30_days
      FROM public.reviews;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reviews-by-rating', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT rating, COUNT(*) AS count
      FROM public.reviews
      GROUP BY rating
      ORDER BY rating DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/reviews-by-business', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT b.name AS business_name,
             COUNT(r.id) AS review_count,
             COALESCE(AVG(r.rating), 0) AS avg_rating
      FROM public.reviews r
      JOIN public.businesses b ON b.id = r."businessId"
      GROUP BY b.name
      ORDER BY review_count DESC
      LIMIT 10;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Cohort Retention -------------------------------------------------
// Groups users by the month they signed up, then shows what % of each
// cohort placed at least one order in each of the following months.
app.get('/api/cohort-retention', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH cohorts AS (
        SELECT id AS user_id, date_trunc('month', "createdAt") AS cohort_month
        FROM public.users
        WHERE "deletedAt" IS NULL
      ),
      order_months AS (
        SELECT o."userId" AS user_id, date_trunc('month', o."createdAt") AS order_month
        FROM public.orders o
        GROUP BY o."userId", date_trunc('month', o."createdAt")
      ),
      activity AS (
        SELECT
          c.user_id,
          c.cohort_month,
          om.order_month,
          (EXTRACT(YEAR FROM om.order_month) - EXTRACT(YEAR FROM c.cohort_month)) * 12
            + (EXTRACT(MONTH FROM om.order_month) - EXTRACT(MONTH FROM c.cohort_month)) AS month_offset
        FROM cohorts c
        JOIN order_months om ON om.user_id = c.user_id
      ),
      cohort_sizes AS (
        SELECT cohort_month, COUNT(*) AS cohort_size
        FROM cohorts
        GROUP BY cohort_month
      )
      SELECT
        TO_CHAR(cs.cohort_month, 'YYYY-MM') AS cohort_month,
        cs.cohort_size,
        a.month_offset,
        COUNT(DISTINCT a.user_id) AS active_users
      FROM cohort_sizes cs
      LEFT JOIN activity a ON a.cohort_month = cs.cohort_month AND a.month_offset >= 0 AND a.month_offset <= 5
      WHERE cs.cohort_month >= date_trunc('month', NOW() - INTERVAL '6 months')
      GROUP BY cs.cohort_month, cs.cohort_size, a.month_offset
      ORDER BY cs.cohort_month ASC, a.month_offset ASC NULLS LAST;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Compare Kitchens -------------------------------------------------

app.get('/api/kitchens-list', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name FROM public.businesses WHERE "deletedAt" IS NULL ORDER BY name ASC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/kitchen-compare', async (req, res) => {
  const ids = (req.query.ids || '').split(',').filter(Boolean);
  if (ids.length === 0) return res.json([]);
  try {
    const result = await pool.query(
      `
      SELECT
        b.id,
        b.name,
        b.city,
        b.status,
        COUNT(DISTINCT o.id) AS total_orders,
        COALESCE(SUM(o.total), 0) AS total_revenue,
        COALESCE(AVG(o.total), 0) AS avg_order_value,
        COUNT(DISTINCT mi.id) AS menu_item_count,
        COALESCE(AVG(r.rating), 0) AS avg_rating,
        COUNT(DISTINCT r.id) AS review_count
      FROM public.businesses b
      LEFT JOIN public.orders o ON o."businessId" = b.id
      LEFT JOIN public.menu_items mi ON mi."businessId" = b.id
      LEFT JOIN public.reviews r ON r."businessId" = b.id
      WHERE b.id = ANY($1::text[])
      GROUP BY b.id, b.name, b.city, b.status;
      `,
      [ids]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Reorder Score -------------------------------------------------

app.get('/api/reorder-score', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH customer_orders AS (
        SELECT o."businessId", o."userId", COUNT(*) AS order_count
        FROM public.orders o
        GROUP BY o."businessId", o."userId"
      )
      SELECT
        b.name AS business_name,
        COUNT(*) AS total_customers,
        COUNT(*) FILTER (WHERE co.order_count > 1) AS repeat_customers,
        ROUND(
          (COUNT(*) FILTER (WHERE co.order_count > 1))::numeric
          / NULLIF(COUNT(*), 0) * 100, 1
        ) AS reorder_rate_pct
      FROM customer_orders co
      JOIN public.businesses b ON b.id = co."businessId"
      GROUP BY b.name
      ORDER BY reorder_rate_pct DESC NULLS LAST;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Onboarding Completeness Score -------------------------------------------------
// Scores each business on 9 optional profile fields it can fill in beyond
// the mandatory signup requirements (permit/ID docs are already required
// at signup, so they aren't counted here).

app.get('/api/onboarding-score', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        b.id,
        b.name,
        b.status,
        (
          (CASE WHEN b."logoUrl" IS NOT NULL THEN 1 ELSE 0 END) +
          (CASE WHEN b."premiseImageUrl" IS NOT NULL THEN 1 ELSE 0 END) +
          (CASE WHEN b.website IS NOT NULL THEN 1 ELSE 0 END) +
          (CASE WHEN b.email IS NOT NULL THEN 1 ELSE 0 END) +
          (CASE WHEN b.description IS NOT NULL AND b.description != '' THEN 1 ELSE 0 END) +
          (CASE WHEN b."foodSpecialty" IS NOT NULL AND array_length(b."foodSpecialty", 1) > 0 THEN 1 ELSE 0 END) +
          (CASE WHEN b.services IS NOT NULL AND array_length(b.services, 1) > 0 THEN 1 ELSE 0 END) +
          (CASE WHEN b.availability IS NOT NULL AND array_length(b.availability, 1) > 0 THEN 1 ELSE 0 END) +
          (CASE WHEN pm.id IS NOT NULL THEN 1 ELSE 0 END)
        ) AS filled_count,
        9 AS total_fields
      FROM public.businesses b
      LEFT JOIN public.chef_payment_methods pm ON pm."businessId" = b.id
      WHERE b."deletedAt" IS NULL
      ORDER BY filled_count ASC;
    `);
    const rows = result.rows.map(r => ({
      ...r,
      completeness_pct: Math.round((r.filled_count / r.total_fields) * 100),
    }));
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Coverage Map -------------------------------------------------

app.get('/api/kitchen-locations', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, name, city, status, latitude, longitude
      FROM public.businesses
      WHERE "deletedAt" IS NULL AND latitude IS NOT NULL AND longitude IS NOT NULL;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Pricing Intelligence -------------------------------------------------
// "Similar items" are grouped by shared tags on menu_items.tags (text[]),
// since there's no category column in the schema.

app.get('/api/pricing-overview', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*) AS total_items,
        COALESCE(AVG(price), 0) AS avg_price,
        COALESCE(MIN(price), 0) AS min_price,
        COALESCE(MAX(price), 0) AS max_price,
        COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY price), 0) AS median_price,
        COUNT(*) FILTER (WHERE tags IS NULL OR array_length(tags, 1) IS NULL) AS untagged_items
      FROM public.menu_items
      WHERE "isAvailable" = true;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pricing-by-tag', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        tag,
        COUNT(*) AS item_count,
        ROUND(AVG(price), 2) AS avg_price,
        MIN(price) AS min_price,
        MAX(price) AS max_price
      FROM public.menu_items, unnest(tags) AS tag
      WHERE "isAvailable" = true
      GROUP BY tag
      HAVING COUNT(*) >= 2
      ORDER BY item_count DESC
      LIMIT 20;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pricing-by-mealtime', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        mt AS meal_time,
        COUNT(*) AS item_count,
        ROUND(AVG(price), 2) AS avg_price
      FROM public.menu_items, unnest("mealTimes") AS mt
      WHERE "isAvailable" = true
      GROUP BY mt
      ORDER BY avg_price DESC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Items priced notably above or below the average for their tag group —
// helps spot over/under-priced items relative to similar items elsewhere.
app.get('/api/price-outliers', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH tag_avg AS (
        SELECT tag, AVG(price) AS avg_price, COUNT(*) AS item_count
        FROM public.menu_items, unnest(tags) AS tag
        WHERE "isAvailable" = true
        GROUP BY tag
        HAVING COUNT(*) >= 3
      ),
      item_vs_tag AS (
        SELECT
          mi.id,
          mi.name,
          mi.price,
          b.name AS business_name,
          t.tag,
          ta.avg_price AS tag_avg_price,
          ROUND(((mi.price - ta.avg_price) / NULLIF(ta.avg_price, 0)) * 100, 1) AS pct_diff
        FROM public.menu_items mi
        JOIN public.businesses b ON b.id = mi."businessId"
        CROSS JOIN LATERAL unnest(mi.tags) AS t(tag)
        JOIN tag_avg ta ON ta.tag = t.tag
        WHERE mi."isAvailable" = true
      )
      SELECT DISTINCT ON (id) id, name, business_name, tag, price, tag_avg_price, pct_diff
      FROM item_vs_tag
      WHERE ABS(pct_diff) >= 30
      ORDER BY id, ABS(pct_diff) DESC;
    `);
    result.rows.sort((a, b) => Math.abs(b.pct_diff) - Math.abs(a.pct_diff));
    res.json(result.rows.slice(0, 30));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Live Orders Feed -------------------------------------------------
// Not true real-time (no websockets in this stack) — the frontend polls
// this endpoint every few seconds to approximate a live feed.

app.get('/api/live-orders', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  try {
    const result = await pool.query(
      `
      SELECT
        o.id,
        u.email AS customer_email,
        b.name AS business_name,
        o.status,
        o."paymentStatus",
        o.total,
        o."createdAt"
      FROM public.orders o
      JOIN public.users u ON u.id = o."userId"
      JOIN public.businesses b ON b.id = o."businessId"
      ORDER BY o."createdAt" DESC
      LIMIT $1;
      `,
      [limit]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- ML Readiness Tracker -------------------------------------------------
// A checklist of data volume/quality thresholds commonly needed before
// building specific ML features. Thresholds are reasonable starting rules
// of thumb, not hard requirements — adjust them as you learn more about
// what a given model actually needs.

app.get('/api/ml-readiness', async (req, res) => {
  try {
    const [orders, users, reviews, menuItems, dateSpan, verifiedUsers] = await Promise.all([
      pool.query(`SELECT COUNT(*) AS c FROM public.orders`),
      pool.query(`SELECT COUNT(*) AS c FROM public.users WHERE "deletedAt" IS NULL`),
      pool.query(`SELECT COUNT(*) AS c FROM public.reviews`),
      pool.query(`SELECT COUNT(*) AS c, COUNT(*) FILTER (WHERE tags IS NOT NULL AND array_length(tags,1) > 0) AS tagged FROM public.menu_items`),
      pool.query(`SELECT EXTRACT(DAY FROM (MAX("createdAt") - MIN("createdAt"))) AS days FROM public.orders`),
      pool.query(`SELECT COUNT(*) AS c FROM public.users WHERE "emailVerified" = true AND "deletedAt" IS NULL`),
    ]);

    const orderCount = Number(orders.rows[0].c);
    const userCount = Number(users.rows[0].c);
    const reviewCount = Number(reviews.rows[0].c);
    const menuItemCount = Number(menuItems.rows[0].c);
    const taggedCount = Number(menuItems.rows[0].tagged);
    const daySpan = Number(dateSpan.rows[0].days || 0);
    const verifiedCount = Number(verifiedUsers.rows[0].c);

    const checklist = [
      {
        feature: 'Demand forecasting',
        metric: 'Total orders',
        current: orderCount,
        threshold: 500,
        ready: orderCount >= 500,
      },
      {
        feature: 'Recommendation engine',
        metric: 'Active users',
        current: userCount,
        threshold: 200,
        ready: userCount >= 200,
      },
      {
        feature: 'Sentiment / review analysis',
        metric: 'Total reviews',
        current: reviewCount,
        threshold: 100,
        ready: reviewCount >= 100,
      },
      {
        feature: 'Content-based filtering',
        metric: 'Tagged menu items',
        current: `${taggedCount}/${menuItemCount}`,
        threshold: '80% tagged',
        ready: menuItemCount > 0 && (taggedCount / menuItemCount) >= 0.8,
      },
      {
        feature: 'Time-series models',
        metric: 'Days of order history',
        current: daySpan,
        threshold: 90,
        ready: daySpan >= 90,
      },
      {
        feature: 'Churn prediction',
        metric: 'Verified users',
        current: verifiedCount,
        threshold: 200,
        ready: verifiedCount >= 200,
      },
    ];

    res.json(checklist);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- Customer Journey -------------------------------------------------
// A funnel from signup through to repeat purchase, subscription, and review —
// each stage counts distinct users, so it shows drop-off at each step.

app.get('/api/customer-journey', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM public.users WHERE "deletedAt" IS NULL) AS signed_up,
        (SELECT COUNT(DISTINCT "userId") FROM public.carts) AS added_to_cart,
        (SELECT COUNT(DISTINCT "userId") FROM public.orders) AS placed_first_order,
        (SELECT COUNT(*) FROM (
          SELECT "userId" FROM public.orders GROUP BY "userId" HAVING COUNT(*) > 1
        ) t) AS became_repeat_customer,
        (SELECT COUNT(DISTINCT "userId") FROM public.meal_plan_subscriptions) AS subscribed_to_plan,
        (SELECT COUNT(DISTINCT "userId") FROM public.reviews) AS left_a_review;
    `);
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// --- ML Model Explorers -------------------------------------------------
// Supporting data for each readiness-tracker model: enough to sanity-check
// whether the underlying patterns look usable, not full model training.

// 1) Demand forecasting: daily order volume, day-of-week pattern, top kitchens
app.get('/api/ml/demand-forecasting', async (req, res) => {
  try {
    const [daily, dow, topKitchens] = await Promise.all([
      pool.query(`
        SELECT TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*) AS order_count
        FROM public.orders
        WHERE "createdAt" >= NOW() - INTERVAL '90 days'
        GROUP BY 1 ORDER BY 1 ASC;
      `),
      pool.query(`
        SELECT TO_CHAR("createdAt", 'Day') AS day_name, EXTRACT(DOW FROM "createdAt") AS dow, COUNT(*) AS order_count
        FROM public.orders
        GROUP BY 1, 2 ORDER BY 2 ASC;
      `),
      pool.query(`
        SELECT b.name AS business_name, COUNT(o.id) AS order_count
        FROM public.orders o
        JOIN public.businesses b ON b.id = o."businessId"
        GROUP BY b.name ORDER BY order_count DESC LIMIT 5;
      `),
    ]);
    res.json({ daily: daily.rows, dayOfWeek: dow.rows, topKitchens: topKitchens.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 2) Recommendation engine: frequently co-ordered item pairs, order breadth per user
app.get('/api/ml/recommendation', async (req, res) => {
  try {
    const [pairs, breadth] = await Promise.all([
      pool.query(`
        SELECT a.name AS item_a, b.name AS item_b, COUNT(*) AS times_together
        FROM public.order_items a
        JOIN public.order_items b ON a."orderId" = b."orderId" AND a.id < b.id
        GROUP BY a.name, b.name
        ORDER BY times_together DESC
        LIMIT 10;
      `),
      pool.query(`
        SELECT
          COUNT(DISTINCT "userId") AS users_with_orders,
          COALESCE(AVG(item_count), 0) AS avg_distinct_items_per_user
        FROM (
          SELECT o."userId", COUNT(DISTINCT oi."menuItemId") AS item_count
          FROM public.orders o
          JOIN public.order_items oi ON oi."orderId" = o.id
          GROUP BY o."userId"
        ) t;
      `),
    ]);
    res.json({ topPairs: pairs.rows, breadth: breadth.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 3) Sentiment analysis: rating distribution, review volume + avg rating over time
app.get('/api/ml/sentiment', async (req, res) => {
  try {
    const [byRating, monthly] = await Promise.all([
      pool.query(`
        SELECT rating, COUNT(*) AS count FROM public.reviews GROUP BY rating ORDER BY rating DESC;
      `),
      pool.query(`
        SELECT TO_CHAR(date_trunc('month', "createdAt"), 'YYYY-MM') AS month,
               COUNT(*) AS review_count, ROUND(AVG(rating), 2) AS avg_rating
        FROM public.reviews
        GROUP BY 1 ORDER BY 1 ASC;
      `),
    ]);
    res.json({ byRating: byRating.rows, monthly: monthly.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 4) Content-based filtering: tag coverage and price-by-tag (reuses pricing tag logic)
app.get('/api/ml/content-filtering', async (req, res) => {
  try {
    const [coverage, byTag] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*) AS total_items,
          COUNT(*) FILTER (WHERE tags IS NOT NULL AND array_length(tags,1) > 0) AS tagged_items
        FROM public.menu_items WHERE "isAvailable" = true;
      `),
      pool.query(`
        SELECT tag, COUNT(*) AS item_count
        FROM public.menu_items, unnest(tags) AS tag
        WHERE "isAvailable" = true
        GROUP BY tag ORDER BY item_count DESC LIMIT 12;
      `),
    ]);
    res.json({ coverage: coverage.rows[0], byTag: byTag.rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 5) Time-series models: daily order counts, used client-side to compute a
// moving average and flag days that deviate sharply from it.
app.get('/api/ml/time-series', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT TO_CHAR(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*) AS order_count
      FROM public.orders
      GROUP BY 1 ORDER BY 1 ASC;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// 6) Churn prediction: bucket users by days since their last order
app.get('/api/ml/churn', async (req, res) => {
  try {
    const result = await pool.query(`
      WITH last_order AS (
        SELECT "userId", MAX("createdAt") AS last_order_at
        FROM public.orders
        GROUP BY "userId"
      )
      SELECT
        CASE
          WHEN NOW() - last_order_at <= INTERVAL '30 days' THEN 'Active (0-30d)'
          WHEN NOW() - last_order_at <= INTERVAL '60 days' THEN 'At risk (31-60d)'
          ELSE 'Churned (60d+)'
        END AS bucket,
        COUNT(*) AS user_count
      FROM last_order
      GROUP BY 1;
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3001;
httpServer.listen(PORT, () => {
  console.log(`Analytics backend running at http://localhost:${PORT}`);
  console.log(`Test the DB connection at http://localhost:${PORT}/api/health`);
  console.log(`Live orders now push via WebSocket, polling the DB every 5s server-side.`);
});
