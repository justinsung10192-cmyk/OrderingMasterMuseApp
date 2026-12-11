-- 0002：行事曆事件加分類欄位（#57）
-- 分類：''（未分類）／考試／作業／活動／其他；Cron 行事曆提醒（#59）以此篩選考試／作業。
ALTER TABLE calendar_events ADD COLUMN category TEXT NOT NULL DEFAULT '';
