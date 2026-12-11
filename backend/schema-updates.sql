-- Дополнительная защита на уровне базы. Выполнить один раз в Supabase:
-- SQL Editor -> New query -> вставить этот текст -> Run.
-- Можно запускать повторно: уже созданные индексы пропускаются.

-- Один символ животного — один участник в игре
create unique index if not exists participants_game_emoji_key
  on participants (game_id, animal_emoji);

-- Один код доступа — один участник в игре
create unique index if not exists participants_game_code_key
  on participants (game_id, access_code_hash);

-- Каждый дарит ровно одному и получает ровно от одного
create unique index if not exists assignments_game_giver_key
  on assignments (game_id, giver_id);
create unique index if not exists assignments_game_recipient_key
  on assignments (game_id, recipient_id);

-- Быстрая загрузка переписки
create index if not exists messages_game_sender_idx
  on messages (game_id, sender_id);
create index if not exists messages_game_recipient_idx
  on messages (game_id, recipient_id);
