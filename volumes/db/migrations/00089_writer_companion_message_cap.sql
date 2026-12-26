-- The Writer Companion's Discussion message cap, 8 KB → 16 KB (#2215).
--
-- An answer may now carry `[[EDIT]]` proposals (#2215, offered from #2222): each quotes a passage of
-- the scene (FIND) and its rewrite (REPLACE), up to three per answer, so an answer can outgrow the
-- 8192 bytes 00087 allowed. The client never cuts a proposal in half: over the cap it drops whole
-- trailing blocks first (`fitDiscussionAnswer`), then cuts the prose (`capMessageText`).
--
-- Mirrored in `src/app/stories/services/beat-ideas/beat-discussion.limits.ts`
-- (`BEAT_DISCUSSION_MAX_MESSAGE_BYTES`); `npm run check:shared-constants` keeps the two equal. The
-- trim to the newest 40 messages stays in 00087.
--
-- Cost: worst case 40 × 16 KB = 640 KB per discussed beat (was 320 KB); a typical one is unchanged
-- at 20–40 KB.
--
-- Replay-safe: the constraint is dropped if it exists and added again.

alter table public.writer_companion_messages
  drop constraint if exists writer_companion_messages_text_size;
alter table public.writer_companion_messages
  add constraint writer_companion_messages_text_size
  check (octet_length(text) <= 16384);
