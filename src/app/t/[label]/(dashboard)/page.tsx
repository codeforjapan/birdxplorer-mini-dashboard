import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { listDailyReports, readSnapshotJson, readText, tenantPaths } from "@/lib/blob";
import { generateMock, mockPublicConfig, shouldUseMock } from "@/lib/mock";
import { readPublicTenant } from "@/lib/tenant/publish";
import { hhmm, isoDate, mmddhhmm, stampJst } from "@/lib/time";
import type { ClustersFile, CrossPostsFile, NotesFile, TimelineFile } from "@/lib/types";
import {
  buildAllDisplayClusters,
  buildDisplayClusters,
  buildTopicDisplay,
  computeStatCards,
  nowMs,
  peakBinIndex,
  safeIsMonitoringEnded,
  safeMonitoringEndedLabel,
  showOtherTab,
  toChartBins,
  toViewNotes,
  visibleNotes,
} from "@/lib/view";
import { CrossPlatformTab } from "@/app/_components/CrossPlatformTab";
import { FetchFailureNotice } from "@/app/_components/FetchFailureNotice";
import { Footer } from "@/app/_components/Footer";
import { Header } from "@/app/_components/Header";
import { ReportSection } from "@/app/_components/ReportSection";
import { StatCards } from "@/app/_components/StatCards";
import { Tabs } from "@/app/_components/Tabs";
import { TimelineExplorer } from "@/app/_components/timeline/TimelineExplorer";

// searchParams を読むので動的なページ。この値を fetch の既定に使うのはビルド時の事前生成だけなので、実質効かない。
export const revalidate = 600;

// generateStaticParams は置かない。searchParams を読むページを ISR にすると、初回生成が DYNAMIC_SERVER_USAGE で 500 になる

type Params = Promise<{ label: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const { label } = await params;
  const config = (await readPublicTenant(label).catch(() => null))?.config;
  if (!config || config.status === "draft") return {};
  return { title: config.siteTitle, description: config.siteDescription };
}

export default async function Page({ params, searchParams }: { params: Params; searchParams: SearchParams }) {
  // 現在時刻は一度だけ取得して使い回す。
  const now = nowMs();
  const [{ label }, sp] = await Promise.all([params, searchParams]);
  const showExcluded = sp.showExcluded === "1";
  const useMock = shouldUseMock(sp.mock);
  const initialTab = sp.tab === "other" ? "other" : "x";

  // モック表示は Blob を持たない手元環境でも見られるよう、設定が読めなければ代わりの設定を使う
  const tenant = useMock ? await readPublicTenant(label).catch(() => null) : await readPublicTenant(label);
  const config = tenant?.config ?? (useMock ? mockPublicConfig(label) : null);
  // draft は作業中の事例なので公開しない（手元のモック表示では確認できるようにする）
  if (!config || (config.status === "draft" && !useMock)) notFound();

  let notesFile: NotesFile | null = null;
  let clustersFile: ClustersFile | null = null;
  let timelineFile: TimelineFile | null = null;
  let crossPostsFile: CrossPostsFile | null = null;
  let cumulativeMarkdown: string | null = null;
  let archiveDates: string[] = [];
  let fetchFailed = false;

  if (useMock) {
    const mock = generateMock(config);
    notesFile = mock.notes;
    clustersFile = mock.clusters;
    timelineFile = mock.timeline;
    crossPostsFile = mock.crossPosts;
    cumulativeMarkdown = mock.report;
    const lastMoment = config.keyMoments.at(-1);
    archiveDates = [isoDate(lastMoment?.at ?? config.monitorStartAt)];
  } else if (tenant) {
    const { slug } = tenant;
    const paths = tenantPaths(slug);
    try {
      [notesFile, clustersFile, timelineFile, crossPostsFile, cumulativeMarkdown, archiveDates] = await Promise.all([
        readSnapshotJson<NotesFile>(paths.notes),
        readSnapshotJson<ClustersFile>(paths.clusters),
        readSnapshotJson<TimelineFile>(paths.timeline),
        readSnapshotJson<CrossPostsFile>(paths.crossPosts),
        readText(paths.cumulativeReport),
        listDailyReports(slug),
      ]);
    } catch {
      // Blob未生成(初回デプロイ)なのか、認証・ネットワーク障害なのかをここでは区別できない。
      // 「クラッシュさせない」(§9)を優先し、失敗時は全データ null のまま
      // ゼロ件相当の表示 + 取得失敗バナーに倒す。
      fetchFailed = true;
    }
  }

  const notes = notesFile?.notes ?? [];
  const clusters = clustersFile?.clusters ?? [];
  const crossPosts = crossPostsFile?.posts ?? [];
  const timeline: TimelineFile = timelineFile ?? {
    generatedAt: now,
    binMinutes: config.binMinutes,
    bins: [],
  };

  // グラフ・凡例・統計カードは常に「除外を除いた」件数で組み立てる(公開向けの正式な数値)。
  // showExcluded はノート単位の閲覧(詳細パネル)にのみ影響する管理ビュー。
  const nonExcluded = notes.filter((n) => !n.excluded);
  // 話題の仕分け（spec.md §4 Stage 3b）があれば凡例・グラフを話題単位で描く。まだ無い事例はクラスタ単位のまま
  const topics = (clustersFile?.topics ?? []).filter((t) => t.retiredAt === null);
  const topicView = topics.length > 0 ? buildTopicDisplay(nonExcluded, clusters, topics) : null;
  const display = topicView?.display ?? buildDisplayClusters(nonExcluded, clusters);
  const chartBins = toChartBins(timeline.bins, display);
  // 他プラットフォームのチャートを X タイムラインと同じ時間軸に揃えるための共通軸。
  // timeline.bins は連続ビンなので、その先頭・本数・刻み幅がそのまま軸になる。
  // bins が空（取得失敗など）のときは null を渡し、非X側は従来どおり自前の範囲にフォールバックする。
  const crossAxis =
    timeline.bins.length > 0
      ? { startAt: timeline.bins[0].startAt, binCount: timeline.bins.length, binMs: timeline.binMinutes * 60 * 1000 }
      : null;
  // レポートのクラスタ別ブロック(design.md §6.7)は9位以下も含めた全クラスタに対応する
  // 必要があるため、グラフ用の上位8+その他集約(display.order)ではなく全件を渡す。
  const allClusters = buildAllDisplayClusters(nonExcluded, clusters);
  const stats = computeStatCards(notes, display, timeline, showExcluded);

  const panelNotes = toViewNotes(visibleNotes(notes, showExcluded), clusters, showExcluded, topicView?.topicOf);

  const generatedAt = timelineFile?.generatedAt ?? notesFile?.generatedAt ?? null;
  const periodLabel =
    timeline.bins.length > 0 ? `${mmddhhmm(timeline.bins[0].startAt)}〜` : "収集準備中";
  const monitoringEnded = safeIsMonitoringEnded(config, now);
  const hasOtherTab = showOtherTab(config, crossPostsFile);

  return (
    <div className="mx-auto flex w-full max-w-[1024px] flex-1 flex-col gap-8 px-4 py-8 sm:px-6">
      <Header
        config={config}
        periodLabel={periodLabel}
        totalNotes={stats.totalNotes}
        updatedAtLabel={generatedAt ? stampJst(generatedAt) : null}
        monitoringEnded={monitoringEnded}
        monitoringEndedLabel={safeMonitoringEndedLabel(config)}
      />

      <Tabs
        initialTab={initialTab}
        xPanel={
          <div className="flex flex-col gap-8">
            <div>
              {fetchFailed && <FetchFailureNotice asOfLabel={hhmm(now)} />}
              <StatCards
                stats={stats}
                binMinutes={timeline.binMinutes}
                config={config}
                largestLabel={topicView ? "最大の話題" : "最大クラスタ"}
              />
            </div>
            <TimelineExplorer
              bins={chartBins}
              legend={display.order}
              notes={panelNotes}
              byTopic={topicView !== null}
              binMinutes={timeline.binMinutes}
              keyMoments={config.keyMoments}
              initialSelectedIndex={peakBinIndex(timeline.bins)}
            />
            {cumulativeMarkdown && (
              <ReportSection
                title="累積レポート"
                metaLine="データソース: BirdXplorer / Xコミュニティノート ・ 更新: 毎日15:00 JST"
                markdown={cumulativeMarkdown}
                clusters={allClusters}
                archiveDates={archiveDates}
              />
            )}
          </div>
        }
        otherPanel={
          hasOtherTab ? (
            crossPosts.length > 0 ? (
              <CrossPlatformTab
                posts={crossPosts}
                axis={crossAxis}
                binMinutes={timeline.binMinutes}
                keyMoments={config.keyMoments}
              />
            ) : (
              <p className="rounded-xl border border-line bg-card p-4 text-[13px] text-label">
                他プラットフォームの観測データはまだありません。
              </p>
            )
          ) : null
        }
      />

      <Footer config={config} />
    </div>
  );
}
