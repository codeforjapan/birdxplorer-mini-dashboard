import { OTHER_CLUSTER_ID } from "@/lib/constants";
import { mmddhhmm } from "@/lib/time";
import type { DisplayCluster, ViewNote } from "@/lib/view";
import { Linkified } from "./Linkified";
import { SearchlightBadges } from "./SearchlightBadges";

/**
 * クラスタ別Note一覧(design.md §6.6)。
 *
 * 詳細パネル(§6.5)が「選択中の時間帯」を軸にノートを並べるのに対し、こちらは
 * 「クラスタ」を軸に並べ替えた相補的なビュー。クラスタは複数日にまたがりうるため、
 * 各ノートの見出しには日付を含む(§6.5のビン見出しのように日付を親側で示せないため)。
 *
 * `notes` はページ側で resolveClusterId 済みの ViewNote (toViewNotes の出力)。
 * グラフ・凡例は9位以下のクラスタを「その他」に集約するが(§3)、ここでは集約前の
 * 実クラスタ単位でグルーピングするため、「その他」に畳まれるクラスタも個別の行として
 * 現れる(意図的な差異。畳むのは表示スペースが限られるグラフ・凡例だけでよい)。
 *
 * 話題単位で表示しているときは、話題ごとの見出しの下にクラスタを並べる(話題別Note一覧)。
 */

/**
 * clusterId が null のノート用の疑似クラスタID。
 *
 * Stage1(関連性判定)で閾値未満と判定されたノートは、Stage2(クラスタ割当)に進めず
 * clusterId: null で確定する(src/app/api/cron/ingest/classify.ts)。つまり excluded な
 * ノートは実質的にすべて無所属になる。ここで弾いてしまうと `?showExcluded=1` で
 * 除外ノートを開いても件数が増えず「除外ノートを見る」というこのフラグの目的を
 * 果たせないため、詳細パネル(§6.5)と同じ「未分類」という1つの行にまとめて必ず表示する。
 */
const UNCLASSIFIED_ID = "__unclassified__";
const UNCLASSIFIED_NAME = "未分類";
const UNCLASSIFIED_COLOR = "var(--color-annotation)";

/**
 * 話題の中で個別に見せるクラスタの数。1〜2件の細かいクラスタが何十本も並ぶと
 * 大きいクラスタが埋もれるため、残りは「ほかN本」の1行に畳む。
 */
const VISIBLE_CLUSTERS_PER_TOPIC = 5;

type ClusterGroup = {
  id: string;
  name: string;
  color: string;
  notes: ViewNote[];
};

/**
 * 同じ名前のクラスタは1行にまとめる。統合されずに同名で残ったクラスタが
 * 別々の行に並ぶと、読み手には同じものが重複して見えるため(DB のクラスタは統合しない)。
 */
function groupByCluster(notes: readonly ViewNote[]): ClusterGroup[] {
  const groups = new Map<string, ClusterGroup>();
  for (const note of notes) {
    const key = note.cluster ? `name:${note.cluster.name}` : UNCLASSIFIED_ID;
    const existing = groups.get(key);
    if (existing) {
      existing.notes.push(note);
    } else {
      groups.set(key, {
        id: key,
        name: note.cluster?.name ?? UNCLASSIFIED_NAME,
        color: note.topic?.color ?? note.cluster?.color ?? UNCLASSIFIED_COLOR,
        notes: [note],
      });
    }
  }

  const list = [...groups.values()];
  for (const g of list) g.notes.sort((a, b) => b.createdAt - a.createdAt); // 新しい順
  // 件数降順。同数はクラスタIDで並びを固定し、再レンダーでの入れ替わりを防ぐ。
  //
  // localeCompare は使わない。ICU データに依存するためサーバー(Node)とブラウザで
  // 比較結果が異なりうる。1件だけのクラスタが多数並ぶこの一覧では順序が入れ替わり、
  // 「server rendered text didn't match」のハイドレーション不一致を引き起こす。
  // コードポイント順の素朴な比較は環境に依存しない。
  list.sort(
    (a, b) =>
      b.notes.length - a.notes.length ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return list;
}

function ClusterRows({
  groups,
  fold = false,
  className,
}: {
  groups: ClusterGroup[];
  /** VISIBLE_CLUSTERS_PER_TOPIC 本を超えた分を1行に畳むか */
  fold?: boolean;
  className?: string;
}) {
  // 1本だけ畳んでも行数は減らないので、2本以上余るときだけ畳む
  const shouldFold = fold && groups.length > VISIBLE_CLUSTERS_PER_TOPIC + 1;
  const shown = shouldFold ? groups.slice(0, VISIBLE_CLUSTERS_PER_TOPIC) : groups;
  const folded = shouldFold ? groups.slice(VISIBLE_CLUSTERS_PER_TOPIC) : [];
  return (
    <ul className={`flex flex-col gap-1 ${className ?? ""}`}>
      {shown.map((g) => (
        <li key={g.id} className="border-b border-line last:border-b-0">
          {/*
            <details>/<summary> はネイティブに aria-expanded 相当の状態・キーボード
            操作(Enter/Space)・トリガーと展開領域の関連付けを提供するため、
            手書きのARIAより優先して使う(design.md §10)。name属性は付けない
            (付けるとブラウザネイティブのアコーディオン排他制御が働き、
            「複数クラスタを同時に開ける」という要件(§6.6)を壊すため)。
          */}
          <details className="group/row">
            <summary
              className="flex cursor-pointer list-none items-center gap-2 rounded-md px-1 py-2 outline-none transition-colors hover:bg-block"
              style={{ transitionDuration: "150ms" }}
            >
              <span
                aria-hidden
                className="inline-block size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: g.color }}
              />
              <span className="min-w-0 flex-1 truncate text-[13px] text-body">
                {g.name}
              </span>
              <span className="tabular shrink-0 text-[11px] text-label">
                {g.notes.length}件
              </span>
            </summary>

            {g.notes.length === 0 ? (
              <p className="mt-1 mb-2 pl-[18px] text-[13px] text-label">
                このクラスタに該当するNoteはありません。
              </p>
            ) : (
              <ul className="mt-1 mb-3 flex flex-col gap-1 pl-[18px]">
                {g.notes.map((note) => (
                  <li
                    key={note.noteId}
                    className="flex flex-col gap-0.5 lg:gap-1 py-1.5 lg:py-1"
                  >
                    {/*
                      横一列(sm以上)だと時刻・バッジ等が幅を固定的に消費し、本文の
                      描画幅が狭まって読みづらくなる。スマホでは時刻・本文・
                      「Xで見る」を縦に並べ、sm以上でのみ横並びに戻す。
                    */}
                    <div className="flex flex-col items-start gap-1 sm:flex-row sm:gap-2.5">
                      <span className="tabular w-[76px] shrink-0 text-[11px] text-label sm:pt-0.5">
                        {mmddhhmm(note.createdAt)}
                      </span>
                      {/*
                        管理ビュー(?showExcluded=1)で除外ノートを開いたときだけ adminInfo が
                        値を持つ(src/lib/view.ts参照)。「未分類」への集約だけでは除外された
                        ものだと一目でわからないため、明示の「除外」ラベルを併記する。
                      */}
                      {note.adminInfo && (
                        <span className="tabular shrink-0 rounded bg-block px-1.5 py-0.5 text-[10px] text-weak sm:mt-0.5">
                          除外
                        </span>
                      )}
                      <p className="w-full min-w-0 break-words text-[13px] leading-[1.7] text-body sm:w-auto sm:flex-1">
                        <Linkified text={note.summary} />
                      </p>
                      {note.searchlight && (
                        <span className="shrink-0 sm:pt-0.5">
                          <SearchlightBadges badge={note.searchlight} />
                        </span>
                      )}
                      <a
                        href={note.postUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 text-[11px] text-label transition-colors hover:text-body sm:pt-0.5"
                        style={{ transitionDuration: "150ms" }}
                      >
                        Xで見る
                      </a>
                    </div>
                    {/*
                      spec.md §4 Stage1「スコア・理由を確認でき、閾値のチューニング検証に使う」を
                      満たす行。本文相当の情報のため text-weak(#4B5563, 対白7.56:1)を使う。
                    */}
                    {note.adminInfo && (
                      <p className="pl-0 text-[11px] leading-[1.5] text-weak sm:pl-[86px]">
                        <span className="tabular">
                          スコア {note.adminInfo.relevance}
                        </span>
                        {note.adminInfo.excludeReason && (
                          <span> ・ {note.adminInfo.excludeReason}</span>
                        )}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </details>
        </li>
      ))}
      {folded.length > 0 && (
        <li className="border-b border-line last:border-b-0">
          <details>
            <summary
              className="flex cursor-pointer list-none items-center gap-2 rounded-md px-1 py-2 outline-none transition-colors hover:bg-block"
              style={{ transitionDuration: "150ms" }}
            >
              <span aria-hidden className="inline-block size-2.5 shrink-0" />
              <span className="tabular min-w-0 flex-1 truncate text-[13px] text-weak">
                ほか{folded.length}本（{folded.reduce((sum, g) => sum + g.notes.length, 0)}件）
              </span>
            </summary>
            <ClusterRows groups={folded} className="mb-2 pl-[18px]" />
          </details>
        </li>
      )}
    </ul>
  );
}

export function ClusterNoteList({
  notes,
  legend,
  byTopic,
  selectedTopicId,
  onClearTopic,
}: {
  notes: ViewNote[];
  legend: DisplayCluster[];
  byTopic: boolean;
  selectedTopicId: string | null;
  onClearTopic: () => void;
}) {
  if (!byTopic) {
    const groups = groupByCluster(notes);
    return (
      <section className="rounded-xl border border-line bg-card p-4 sm:p-5">
        <h2 className="text-[14px] font-semibold text-heading">クラスタ別Note一覧</h2>
        {groups.length === 0 ? (
          <p className="mt-4 text-[13px] text-label">該当するNoteはありません。</p>
        ) : (
          <ClusterRows groups={groups} className="mt-3" />
        )}
      </section>
    );
  }

  // 凡例と同じ話題を件数の多い順に並べ、その他は最後に置く。凡例で選んだ話題があればそれだけにする
  const sections: { id: string; name: string; color: string; notes: ViewNote[] }[] = [...legend]
    .sort((a, b) =>
      a.id === OTHER_CLUSTER_ID ? 1 : b.id === OTHER_CLUSTER_ID ? -1 : b.count - a.count || a.colorIndex - b.colorIndex,
    )
    .map((t) => ({ id: t.id, name: t.name, color: t.color, notes: notes.filter((n) => n.topic?.id === t.id) }));
  // 凡例は除外ノートを数えないので、管理ビューで除外ノートしか無い話題は凡例に無い。一覧からは落とさない
  const inLegend = new Set(sections.map((t) => t.id));
  for (const n of notes) {
    if (!n.topic || inLegend.has(n.topic.id)) continue;
    inLegend.add(n.topic.id);
    const topicId = n.topic.id;
    sections.push({ ...n.topic, notes: notes.filter((m) => m.topic?.id === topicId) });
  }
  // 管理ビューの除外ノートはほぼ未分類（話題を持たない）なので、最後に1節にまとめて必ず見せる
  const unclassified = notes.filter((n) => n.topic === null);
  if (unclassified.length > 0) {
    sections.push({ id: UNCLASSIFIED_ID, name: UNCLASSIFIED_NAME, color: UNCLASSIFIED_COLOR, notes: unclassified });
  }
  const visible = sections.filter((t) => t.notes.length > 0 && (selectedTopicId === null || t.id === selectedTopicId));
  const selected = legend.find((t) => t.id === selectedTopicId);

  return (
    <section className="rounded-xl border border-line bg-card p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[14px] font-semibold text-heading">話題別Note一覧</h2>
        {selected ? (
          <button
            type="button"
            onClick={onClearTopic}
            aria-label={`「${selected.name}」の絞り込みを解除`}
            className="shrink-0 rounded-md border border-line px-2 py-0.5 text-[11px] text-weak transition-colors hover:text-body"
            style={{ transitionDuration: "150ms" }}
          >
            「{selected.name}」で絞り込み中 ✕
          </button>
        ) : (
          <span className="shrink-0 text-[10px] text-label">凡例の話題をクリックで絞り込み</span>
        )}
      </div>

      {visible.length === 0 ? (
        <p className="mt-4 text-[13px] text-label">該当するNoteはありません。</p>
      ) : (
        <div className="mt-3 flex flex-col gap-5">
          {visible.map((t) => {
            const groups = groupByCluster(t.notes);
            return (
              <div key={t.id}>
                <h3 className="flex items-center gap-2 border-l-4 pl-2" style={{ borderColor: t.color }}>
                  <span className="text-[13px] font-semibold text-heading">{t.name}</span>
                  <span className="tabular text-[11px] text-label">
                    {t.notes.length}件 ・ {groups.length}クラスタ
                  </span>
                </h3>
                <ClusterRows groups={groups} fold className="mt-1" />
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
