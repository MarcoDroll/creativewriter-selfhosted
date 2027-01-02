-- 00091: the story list's card previews, one call per page of cards (#226).
--
-- StoryPreviewService used to read the WHOLE `content` of each story's first scene, one request per
-- card, to show 150 characters of it. A scene is ProseMirror HTML, and a beat node carries its
-- generated text, staging notes and review in attributes (`data-content`, ...), so the bytes per
-- card could be many times the prose shown. PostgREST cannot substring, hence this RPC.
--
-- get_story_previews returns, for each story id given that has a scene, a short prefix of its first
-- scene (chapter order, then scene order), with the bulk removed in SQL before `left()`:
--   1. A beat node as the editor writes it (`<div class="beat-ai-node" ...>`, its optional
--      "🎭 Beat AI / Prompt:" body, `</div>`) is removed whole. Attribute values are double-quoted
--      with `"` escaped as `&quot;`, and text has `<` escaped as `&lt;`, so the quote-aware tag
--      pattern below cannot run past a tag's end.
--   2. Any other beat node's opening tag becomes a bare `<div class="beat-ai-node">`, so the
--      client's `.beat-ai-node` selector still removes it (an older shape step 1 does not know).
--   3. Every other start tag loses its attributes (`<p style="...">` -> `<p>`, and an inline
--      `<img src="data:...">` -> `<img>`).
--   4. `left(..., 400)`. `truncated` says whether anything was cut, so the client can add its
--      ellipsis even when the prefix holds under 150 characters of text.
-- The client turns the prefix into text with the same htmlToText as before. A tag or entity cut at
-- the end is dropped or shown at the tail, past the 150 characters kept.
--
-- The passes run over the first 64 KiB (65,536 characters) only: `substr` reads a slice where the
-- storage allows, and the regexes never walk a multi-MB inline image to keep 400 characters. A cut
-- inside a tag leaves an unterminated tag at the end, which the client's HTML parser drops. A scene
-- whose first 64 KiB is all one huge beat or image therefore previews empty. On
-- dev (2026-12-22) a beat's opening tag averaged 7 KB and peaked at 39 KB, and the three passes
-- took ~27 ms for all 16 stories' first scenes.
--
-- 400 characters: on dev (2026-12-22, 16 stories) every first scene with 150 characters of text
-- reached them within 175 characters of the stripped HTML. The rest is room for paragraph tags,
-- marks, empty paragraphs and a beat node step 1 does not recognize (all 705 beats on dev matched
-- it). A scene opening with ~30 empty paragraphs shows a shorter preview, with its ellipsis.
--
-- SECURITY INVOKER: row-level security applies, and the explicit `user_id = (SELECT auth.uid())`
-- filters (evaluated once, not per row) use the (user_id, story_id) index. Only the first scene's
-- `content` is read: the LATERAL picks its id from the scene and chapter metadata, then one join
-- reads that row.
--
-- Replay-safe: one definition, CREATE OR REPLACE, signature and return type never changed.

CREATE OR REPLACE FUNCTION public.get_story_previews(p_story_ids uuid[])
RETURNS TABLE (story_id uuid, preview_html text, truncated boolean)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH firsts AS (
    SELECT ids.story_id, f.scene_id
    -- Each id once, and at most 200 of them (the list sends a page, 50 to 55): the regex passes
    -- cost CPU per id, so a call cannot ask for the same story thousands of times.
    FROM (SELECT DISTINCT u.id AS story_id FROM unnest(p_story_ids[1:200]) AS u(id)) AS ids
    CROSS JOIN LATERAL (
      SELECT s.id AS scene_id
      FROM public.scenes s
      JOIN public.chapters c ON c.id = s.chapter_id
      WHERE s.story_id = ids.story_id
        AND s.user_id = (SELECT auth.uid())
        AND c.user_id = (SELECT auth.uid())
      ORDER BY c."order", s."order", s.id
      LIMIT 1
    ) f
  ),
  cut AS (
    SELECT fi.story_id, substr(sc.content, 1, 65536) AS head
    FROM firsts fi
    JOIN public.scenes sc ON sc.id = fi.scene_id
  ),
  stripped AS (
    SELECT cu.story_id,
           length(cu.head) = 65536 AS head_cut,
           regexp_replace(
             regexp_replace(
               regexp_replace(
                 COALESCE(cu.head, ''),
                 -- 1. a whole beat node as the editor writes it
                 $re$<div\s+class="beat-ai-node"(?:[^>"']|"[^"]*"|'[^']*')*>(?:<div(?:[^>"']|"[^"]*"|'[^']*')*><strong>[^<]*</strong><div(?:[^>"']|"[^"]*"|'[^']*')*>[^<]*</div></div>)?</div>$re$,
                 '', 'g'),
               -- 2. any other beat node's opening tag, bare
               $re$<div\s(?:[^>"']|"[^"]*"|'[^']*')*class="[^"]*beat-ai-node[^"]*"(?:[^>"']|"[^"]*"|'[^']*')*>$re$,
               '<div class="beat-ai-node">', 'g'),
             -- 3. every other start tag, without its attributes
             $re$<(?!div class="beat-ai-node">)([a-zA-Z][a-zA-Z0-9-]*)\s(?:[^>"']|"[^"]*"|'[^']*')*>$re$,
             '<\1>', 'g') AS html
    FROM cut cu
  )
  SELECT st.story_id, left(st.html, 400), st.head_cut OR length(st.html) > 400
  FROM stripped st;
$$;

REVOKE ALL ON FUNCTION public.get_story_previews(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_story_previews(uuid[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_story_previews(uuid[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_story_previews(uuid[]) TO service_role;
