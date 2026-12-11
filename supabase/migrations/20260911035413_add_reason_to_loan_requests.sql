ALTER TABLE "loanRequests" ADD COLUMN IF NOT EXISTS reason TEXT;
NOTIFY pgrst, 'reload schema';
