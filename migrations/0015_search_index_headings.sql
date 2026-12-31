-- Stage 2: separate heading text for distinct heading ranking. Heading text
-- (H2-H6) is now stored apart from body_text so it can be weighted
-- independently of the title (first H1) and body terms. GitHub Markdown
-- remains canonical; this column is derived and rebuildable.
ALTER TABLE search_index ADD COLUMN headings TEXT NOT NULL DEFAULT '';
