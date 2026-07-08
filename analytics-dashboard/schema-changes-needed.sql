-- =====================================================================
-- These two changes need your MAIN APP's backend code updated too, not
-- just the database. Running the SQL alone gets you an empty column/table
-- that nothing ever writes to. Read the notes above each block.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Delivered timestamp (for Delivery Performance)
-- ---------------------------------------------------------------------
-- Run this against the database (as postgres, not analytics_readonly):

ALTER TABLE public.orders ADD COLUMN "deliveredAt" TIMESTAMP(3);

-- App-side change needed (in qavaeat-v2, not this dashboard):
-- Wherever your backend updates an order's status to DELIVERED (likely
-- in a route like src/routes/orders.ts or wherever order status
-- transitions happen), add:
--
--   await prisma.orders.update({
--     where: { id: orderId },
--     data: { status: 'DELIVERED', deliveredAt: new Date() }
--   });
--
-- You'll also need to add deliveredAt to your Prisma schema.prisma for
-- the orders model, then run `npx prisma generate` (and a migration if
-- you use `prisma migrate` rather than raw SQL) so the Prisma client
-- knows the column exists.
--
-- Once real deliveredAt values start appearing, this dashboard can compute:
--   - average time from createdAt to deliveredAt (delivery speed)
--   - % of orders delivered within a target window
--   - delivery time trends by kitchen, by day, by service type


-- ---------------------------------------------------------------------
-- 2) Notifications table
-- ---------------------------------------------------------------------
-- Run this against the database (as postgres, not analytics_readonly):

CREATE TABLE public.notifications (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "userId" TEXT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,           -- e.g. 'ORDER_PLACED', 'PAYMENT_RECEIVED', 'ORDER_DELIVERED'
  title TEXT NOT NULL,
  body TEXT,
  "isRead" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX notifications_userId_idx ON public.notifications ("userId");
CREATE INDEX notifications_type_idx ON public.notifications (type);

-- Grant the analytics role read access once this table exists:
GRANT SELECT ON public.notifications TO analytics_readonly;

-- App-side change needed:
-- Add a corresponding model to schema.prisma, run a migration, then insert
-- a row wherever a notification-worthy event happens in your backend —
-- e.g. right after an order is placed, a payment succeeds, or an order
-- is marked delivered:
--
--   await prisma.notifications.create({
--     data: {
--       userId: order.userId,
--       type: 'ORDER_PLACED',
--       title: 'Order placed',
--       body: `Your order from ${business.name} has been placed.`,
--     }
--   });
--
-- Once real rows start appearing, this dashboard can show: notification
-- volume over time, breakdown by type, and read/unread rates.
