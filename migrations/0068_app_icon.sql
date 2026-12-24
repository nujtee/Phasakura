-- Migration 0068: app icon for "install as an app" (Android / iOS home screen).
-- A square PNG made from the site logo in the admin's browser (Settings → Branding), stored as a LOGO asset.
-- Until one is saved, the web app manifest falls back to the favicon.
ALTER TABLE branding_settings ADD COLUMN app_icon_asset_id TEXT REFERENCES media_assets (id);
