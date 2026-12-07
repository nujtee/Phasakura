-- E-mail notifications: which provider sends when both Zoho Mail and Resend secrets are set.
-- NULL = automatic (Zoho Mail when its secrets are set, else Resend) — what every site did before. Additive only.
ALTER TABLE email_settings ADD COLUMN provider TEXT CHECK (provider IS NULL OR provider IN ('ZOHO', 'RESEND'));
