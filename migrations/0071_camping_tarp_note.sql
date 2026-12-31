-- Migration 0071: a short note under "Add a tarp area" on the camping booking form, per language
-- (e.g. "Tents larger than 3×3 m: please add a tarp area"). Empty = no note.
ALTER TABLE camping_setting_translations ADD COLUMN tarp_note TEXT;
