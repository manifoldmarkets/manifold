begin;

-- Only the service role needs to save blank topics.
drop policy if exists "public write access" on public.user_topics;

drop policy if exists "user can insert" on public.user_seen_chats;

create policy "user can insert" on public.user_seen_chats for insert
with
  check (
    firebase_uid () is not null
    and user_id = firebase_uid ()
  );

drop policy if exists "private member insert" on public.private_user_seen_message_channels;

create policy "private member insert" on public.private_user_seen_message_channels for insert
with
  check (
    firebase_uid () is not null
    and user_id = firebase_uid ()
    and can_access_private_messages (channel_id, firebase_uid ())
  );

commit;
