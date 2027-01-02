-- 00098: set_story_favorites(story_id, lists) — four more favorites lists (#655).
--
-- WHY. Codex AI, Research, Story Planning and Scene Chat get a favorites list of their own. 00073 refuses a list name
-- it does not know (22023), so a star on one of them in a story with its own list would be taken back.
--
-- The function is 00073's, unchanged but for the four names: same signature, return type, caps (32 entries, 512
-- characters an id), invoker rights, `search_path` and grants. See 00073 for why it is written the way it is.
-- No table, column or row changes: the lists live in `stories.settings`, and a story without them has empty ones.
--
-- Replay-safe: CREATE OR REPLACE with an unchanged return type. 00073 replayed puts the five names back, and this file
-- follows it in the same run.

create or replace function public.set_story_favorites(p_story_id uuid, p_lists jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_lists jsonb := '{}'::jsonb;
  v_key text;
  v_value jsonb;
  v_result jsonb;
begin
  if v_user is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if p_lists is null or jsonb_typeof(p_lists) <> 'object' then
    raise exception 'lists must be a JSON object' using errcode = '22023';
  end if;

  for v_key, v_value in select key, value from jsonb_each(p_lists) loop
    -- Mirrors FAVORITE_LIST_KEYS (src/app/shared/utils/model-favorites.utils.ts), compared by
    -- `npm run check:shared-constants`: a list the client knows and this refuses fails every star.
    if v_key not in (
      'beatInput', 'sceneSummary', 'rewrite', 'characterChat', 'roleplay',
      'codexAi', 'research', 'storyPlanning', 'sceneChat'
    ) then
      raise exception 'unknown favorites list %', v_key using errcode = '22023';
    end if;
    -- Nested rather than one OR: SQL does not promise to evaluate an OR left to right, and
    -- jsonb_array_length raises on a non-array.
    if jsonb_typeof(v_value) <> 'array' then
      raise exception 'favorites list % must be an array of at most 32 model ids', v_key using errcode = '22023';
    end if;
    if jsonb_array_length(v_value) > 32 or exists (
      select 1 from jsonb_array_elements(v_value) as element
       where jsonb_typeof(element) <> 'string' or length(element #>> '{}') > 512
    ) then
      raise exception 'favorites list % must be an array of at most 32 model ids', v_key using errcode = '22023';
    end if;
    v_lists := v_lists || jsonb_build_object(v_key, v_value);
  end loop;

  update public.stories as s
     set settings = (
       with base as (
         select case when jsonb_typeof(s.settings) = 'object' then s.settings else '{}'::jsonb end as settings
       ), merged as (
         select base.settings,
                case when jsonb_typeof(base.settings -> 'favoriteModelLists') = 'object'
                     then base.settings -> 'favoriteModelLists' else '{}'::jsonb end || v_lists as lists
           from base
       )
       select jsonb_set(merged.settings, '{favoriteModelLists}', merged.lists)
              || case when v_lists ? 'beatInput'
                      then jsonb_build_object('favoriteModels', v_lists -> 'beatInput')
                      else '{}'::jsonb end
         from merged
     )
   where s.id = p_story_id
     and s.user_id = v_user
  returning jsonb_build_object(
    'favoriteModelLists', s.settings -> 'favoriteModelLists',
    'favoriteModels', s.settings -> 'favoriteModels'
  ) into v_result;

  if not found then
    raise exception 'story not found' using errcode = 'P0002';
  end if;

  return v_result;
end;
$$;

-- Authors only. `create function` grants EXECUTE to PUBLIC, which reaches `anon`; it would get
-- 42501 anyway (no `auth.uid()`), but there is no reason to expose it. No `service_role` grant:
-- a service caller has no `auth.uid()` either, so it could only ever be refused.
revoke execute on function public.set_story_favorites(uuid, jsonb) from public, anon;
grant execute on function public.set_story_favorites(uuid, jsonb) to authenticated;
