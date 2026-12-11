-- 2026-12-11 全系統健檢：樂觀鎖版本欄位＋熱門查詢複合索引＋場次唯一性。
-- 只加欄位與索引，不動既有資料。索引皆經本機 EXPLAIN QUERY PLAN 驗證
-- （學期規模合成資料：orders 7,800、transactions 11,244、menu_items 2,400）。

-- 金流「認領」式樂觀鎖：batch 第一句以 version 認領，其餘每句以新 version 為 guard，
-- 保證全有全無（修掉部分提交後才丟 CONFLICT、錢與交易紀錄對不上的問題）。
ALTER TABLE users ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN version INTEGER NOT NULL DEFAULT 0;

-- myOrders / 錢包訂單 / 核銷 / 儲值抵欠：原本 planner 無統計時誤選 idx_orders_status
-- 掃全班訂單排序（2.54ms），複合索引後 0.48ms。
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders (user_id, is_deleted, created_at DESC);
-- 每日菜單月份範圍查詢（配合 LIKE 改範圍查詢）
CREATE INDEX IF NOT EXISTS idx_menu_class_date ON menu_items (class_id, menu_date, sort_order);
-- 請假列表（本人）
CREATE INDEX IF NOT EXISTS idx_leave_user ON leave_requests (class_id, user_id, leave_date DESC);
-- Cron 訂餐開始通知（原本全表掃描）
CREATE INDEX IF NOT EXISTS idx_sessions_open_notice ON sessions (is_open, is_deleted, start_notice_sent)
  WHERE is_open = 1 AND is_deleted = 0 AND start_notice_sent = 0;
-- 週排程查詢
CREATE INDEX IF NOT EXISTS idx_sessions_week_date ON sessions (class_id, week_label, order_date, cutoff_at);
-- 自訂欠費列表排序
CREATE INDEX IF NOT EXISTS idx_debt_cred_created ON custom_debts (class_id, creditor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_debt_debt_created ON custom_debts (class_id, debtor_id, created_at DESC);
-- 註：未加 sessions (class,store,order_date) 唯一索引——同店同日多場次是否為
-- 合法業務需求未經使用者確認，不擅自禁止；Cron 補展開改以單句
-- INSERT ... WHERE NOT EXISTS 原子防重複。
