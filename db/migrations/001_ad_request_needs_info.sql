-- وضعیت جدید صف: به‌جای رد قطعی، ادمین می‌تواند از آگهی‌دهنده اطلاعات بخواهد.
-- مقدار enum باید در تراکنش جداگانه اضافه شود تا استفاده از آن در همان تراکنش
-- توسط PostgreSQL رد نشود.
ALTER TYPE ad_request_status ADD VALUE IF NOT EXISTS 'needs_info';
