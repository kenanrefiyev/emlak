-- Owners hear about moderation decisions, confirmed payments and ads about to expire.
ALTER TYPE "NotificationType" ADD VALUE 'AD_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE 'AD_REJECTED';
ALTER TYPE "NotificationType" ADD VALUE 'AD_EXPIRING';
ALTER TYPE "NotificationType" ADD VALUE 'PAYMENT_CONFIRMED';
