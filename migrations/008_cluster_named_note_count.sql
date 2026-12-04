-- recluster が最後に名前を確かめたときの件数。ここから大きく増えたクラスタだけを改名の候補にする。
-- null は未記録（既存のクラスタと、作られたばかりのクラスタ）。次の recluster で件数を記録する
alter table clusters add column if not exists named_note_count integer;
