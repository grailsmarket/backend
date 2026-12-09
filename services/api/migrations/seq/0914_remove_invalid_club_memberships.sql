-- Remove club memberships whose names fail ENSIP-15 normalization.
--
-- These names can't be normalized (disallowed characters, spaces, mixed scripts, empty
-- labels), so they don't resolve as ENS names. Most have no ens_names row, so the
-- club-stats worker counted them as "available", and the club-filtered search listed
-- them under Available. manage-clubs now rejects such names on import.
--
-- Deleting fires the club_memberships triggers: clubs.member_count is recomputed, and an
-- ens_names row that carried the club loses it (the notify trigger pushes that to
-- Elasticsearch). The status counts update on the next club-stats run.
--
-- Expected: DELETE 68 (1ksurnames 18, prepunks 50). Re-running deletes nothing.

BEGIN;

DELETE FROM club_memberships cm
USING (VALUES
  ('1ksurnames', 'al numan.eth'),      -- disallowed character: " " {20}
  ('1ksurnames', 'aydın.eth'),         -- disallowed character: "ı" {131}
  ('1ksurnames', 'da conceiçao.eth'),  -- disallowed character: " " {20}
  ('1ksurnames', 'da costa.eth'),      -- disallowed character: " " {20}
  ('1ksurnames', 'da cruz.eth'),       -- disallowed character: " " {20}
  ('1ksurnames', 'da silva.eth'),      -- disallowed character: " " {20}
  ('1ksurnames', 'de almeida.eth'),    -- disallowed character: " " {20}
  ('1ksurnames', 'de jesus.eth'),      -- disallowed character: " " {20}
  ('1ksurnames', 'de la cruz.eth'),    -- disallowed character: " " {20}
  ('1ksurnames', 'dela cruz.eth'),     -- disallowed character: " " {20}
  ('1ksurnames', 'de lima.eth'),       -- disallowed character: " " {20}
  ('1ksurnames', 'de oliveira.eth'),   -- disallowed character: " " {20}
  ('1ksurnames', 'de sousa.eth'),      -- disallowed character: " " {20}
  ('1ksurnames', 'dos santos.eth'),    -- disallowed character: " " {20}
  ('1ksurnames', 'ou yang.eth'),       -- disallowed character: " " {20}
  ('1ksurnames', 'yıldırım.eth'),      -- disallowed character: "ı" {131}
  ('1ksurnames', 'yıldız.eth'),        -- disallowed character: "ı" {131}
  ('1ksurnames', 'yılmaz.eth'),        -- disallowed character: "ı" {131}
  ('prepunks', '$hex[07cb57].eth'),    -- disallowed character: "[" {5B}
  ('prepunks', '10/1/1949.eth'),       -- disallowed character: "/" {2F}
  ('prepunks', 'bāṃlādēśa.eth'),       -- disallowed character: "ṃ" {1E43}
  ('prepunks', 'bəɾsəˈlonə.eth'),      -- disallowed character: "ə" {259}
  ('prepunks', 'bhāratgaṇarājya.eth'), -- disallowed character: "ṇ" {1E47}
  ('prepunks', 'black_jack.eth'),      -- underscore allowed only at start
  ('prepunks', 'butkutė.eth'),         -- disallowed character: "ė" {117}
  ('prepunks', 'ceptelefonları.eth'),  -- disallowed character: "ı" {131}
  ('prepunks', 'coinbase..eth'),       -- empty label
  ('prepunks', 'đorđević.eth'),        -- disallowed character: "đ" {111}
  ('prepunks', 'dvořáková.eth'),       -- disallowed character: "ř" {159}
  ('prepunks', '..........eth'),       -- empty label
  ('prepunks', '§§§§§§§.eth'),         -- disallowed character: "§" {A7}
  ('prepunks', '×××××××.eth'),         -- disallowed character: "×" {D7}
  ('prepunks', '╯°□°╯┻━┻.eth'),        -- disallowed character: "╯" {256F}
  ('prepunks', 'hacıyev.eth'),         -- disallowed character: "ı" {131}
  ('prepunks', 'halkbankası.eth'),     -- disallowed character: "ı" {131}
  ('prepunks', 'həsənov.eth'),         -- disallowed character: "ə" {259}
  ('prepunks', 'jankauskienė.eth'),    -- disallowed character: "ė" {117}
  ('prepunks', 'johnson&johnson.eth'), -- disallowed character: "&" {26}
  ('prepunks', 'kalniņš.eth'),         -- disallowed character: "ņ" {146}
  ('prepunks', 'kārkliņš.eth'),        -- disallowed character: "ņ" {146}
  ('prepunks', 'kavaliauskienė.eth'),  -- disallowed character: "ė" {117}
  ('prepunks', 'kazlauskienė.eth'),    -- disallowed character: "ė" {117}
  ('prepunks', 'kļaviņš.eth'),         -- disallowed character: "ļ" {13C}
  ('prepunks', 'krūmiņš.eth'),         -- disallowed character: "ņ" {146}
  ('prepunks', 'liepiņš.eth'),         -- disallowed character: "ņ" {146}
  ('prepunks', 'məmmədov.eth'),        -- disallowed character: "ə" {259}
  ('prepunks', 'oʻzbekiston.eth'),     -- disallowed character: "ʻ" {2BB}
  ('prepunks', 'ozoliņš.eth'),         -- disallowed character: "ņ" {146}
  ('prepunks', 'oдноклассники.eth'),   -- illegal mixture: Latin + Cyrillic "д" {434}
  ('prepunks', 'paulauskienė.eth'),    -- disallowed character: "ė" {117}
  ('prepunks', 'petrauskienė.eth'),    -- disallowed character: "ė" {117}
  ('prepunks', 'rəsulov.eth'),         -- disallowed character: "ə" {259}
  ('prepunks', 'sabancı.eth'),         -- disallowed character: "ı" {131}
  ('prepunks', 'stankevičienė.eth'),   -- disallowed character: "ė" {117}
  ('prepunks', '_token_.eth'),         -- underscore allowed only at start
  ('prepunks', '_toshi_.eth'),         -- underscore allowed only at start
  ('prepunks', 'türkhavayolları.eth'), -- disallowed character: "ı" {131}
  ('prepunks', 'urbonienė.eth'),       -- disallowed character: "ė" {117}
  ('prepunks', 'vakıfbank.eth'),       -- disallowed character: "ı" {131}
  ('prepunks', 'vasiliauskienė.eth'),  -- disallowed character: "ė" {117}
  ('prepunks', 'vəliyev.eth'),         -- disallowed character: "ə" {259}
  ('prepunks', 'việtnam.eth'),         -- disallowed character: "ệ" {1EC7}
  ('prepunks', 'yıldırım.eth'),        -- disallowed character: "ı" {131}
  ('prepunks', 'ziraatbankası.eth'),   -- disallowed character: "ı" {131}
  ('prepunks', 'žukauskienė.eth'),     -- disallowed character: "ė" {117}
  ('prepunks', 'еthеreum.eth'),        -- illegal mixture: Cyrillic + Latin "t" {74}
  ('prepunks', 'еthеrеum.eth'),        -- illegal mixture: Cyrillic + Latin "t" {74}
  ('prepunks', 'ххххххх.eth')          -- whole-script confusable: Cyrillic/Latin
) AS invalid(club_name, ens_name)
WHERE cm.club_name = invalid.club_name
  AND cm.ens_name = invalid.ens_name;

COMMIT;
