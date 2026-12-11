-- 話題グループ: クラスタの上にかぶせる表示用の仕分け（docs/spec.md §4 Stage 3b）。
-- ノートとクラスタのラベルは書き換えない。画面が話題を使わなければクラスタ単位の表示に戻るだけ。
-- 行は削除せず、使わなくなった話題は retired_at を立てる（ID を使い回さないため）
create table if not exists topics (
  tenant_id   text not null references tenants (slug),
  id          text not null,
  name        text not null,
  description text not null,
  -- パレット添字（0-7）。作ったときに空いている番号を選び、以後変えない
  color_index integer not null,
  created_at  bigint not null,
  retired_at  bigint,
  primary key (tenant_id, id)
);

-- null はその他
alter table clusters add column if not exists topic_id text;
-- add constraint に if not exists が無いので、並行したコールドスタートに備えて先に落とす
alter table clusters drop constraint if exists clusters_topic_id_fkey;
alter table clusters add constraint clusters_topic_id_fkey foreign key (tenant_id, topic_id) references topics (tenant_id, id);
