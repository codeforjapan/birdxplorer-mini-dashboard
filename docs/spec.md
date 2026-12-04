# コミュニティノートタイムライン 令和8年熊本地震 — 仕様書 v1.1（確定版）

**確定日**: 2026-07-29
**関連文書**: 「コミュニティノートタイムライン 令和8年熊本地震 — デザイン仕様書 v2.1」（`docs/design.md`。UI実装はそちらに準拠）
**目的**: 令和8年熊本地震（2026年7月28日 16:27・M7.1）を起点に流通した情報に対するXコミュニティノートを継続収集し、LLMで動的にクラスタリングして公開サイトに可視化する。地震という一点の出来事の周辺に、何時間後にどのような噂・指摘が湧いたかを読み取れるようにする
**運用期間**: 公開開始 〜 **2026年8月31日**（以降は自動停止、静的アーカイブとして残置）

### v1.1 の改訂（公開直前・2026-07-29）

公開に伴い、対外的な提示のしかたを2点だけ変更した。パイプライン・データモデルは v1.0 のまま。

1. **サイト名と対外文言を「誤情報」断定から「コミュニティノート」の提示に変更**。収集対象には「評価不足」「有用でない」と評価されたノートも含まれるため、サイト側が元投稿を虚偽と判定しているという読み方を成立させない。分類器・レポート生成の内部プロンプトが用いる「誤情報・撹乱情報」という判断基準（§4）は精度に直結するため変更しない（※その後 v3 で判断基準を「今回の熊本地震に関係するか」へ変更した。詳細は §4。）
2. **§8-8「訂正・削除依頼の窓口がない（受容リスク）」を撤回**し、GitHub Issues を窓口として設けた
3. **ポリシーページ（§11 手順8）を設けない判断に変更した**。匿名化の限界・収集範囲・運営主体・データ出典・運用期間は、サイト上には記載せず本文書にのみ記録する。サイトに残る対外的な説明は、フッタの窓口と一次情報への導線、ヘッダのノート注記、レポート内の「AI生成・人手検証なし」の明示のみとなる（§8-3 の緩和策はこれに伴い取り下げ、受容リスクに戻した）

### v2 の改訂（マルチテナント化・2026-10）

1つのデプロイで複数の事例（テナント）を動かす構成に変更した。**以降の本文のうち熊本地震に固有の記述（名称・日付・閾値60・cron の10分間隔・§10 の `MONITOR_*`）は「熊本の例」であり、実際の値は事例設定が持つ。** 設計の経緯は `docs/superpowers/specs/2026-10-23-multi-tenant-dashboard-design.md`、立ち上げ手順は `docs/tenant-runbook.md`。

- **事例設定**: 監視期間（`monitorStartAt` / `monitorEndDate`）・検索キーワード・LLM の主語（`llmContextPhrase*`）・基準時刻（`keyMoments`）・フッターの一次情報などは、`src/lib/event.ts` ではなく Neon の `tenants` テーブルが持つ。分類プロンプトの判断基準は事例の型（`disaster` / `election`、`src/lib/tenant/presets.ts`）が既定値を持ち、事例ごとの `overrides`（空値は「上書きしない」）で調整する。作成・更新は `scripts/tenant-upsert.ts`（§11）。
- **DB**: 全テーブルに `tenant_id`（`tenants.slug` への外部キー）を持ち、主キー・一意性・インデックスは `(tenant_id, …)` 起点。他の事例と同じ `note_id` が両方に存在しても、分類・クラスタ・除外は互いに影響しない。`migrations/006_tenants.sql` は新しい（空の）DB 専用。`migrate()` は適用済みを `schema_migrations` に記録して1回しか流さない。
- **Blob**: 事例ごとに `tenants/{slug}/` 配下へ書く（§5.2）。事例一覧は `tenants/index.json`。
- **slug と URL**: slug は作成時に採番する変わらない識別子（英小文字と数字10文字。DB の `tenant_id` と Blob のパス）で、URL には出さない。URL のサブドメインは `settings.hostLabel` で、後から変えられ、事例間で一意（`migrations/007`）。連番にしないのは、手元の DB と試験環境の Blob をつないだときに DB ごとに同じ番号が振られて他の事例の Blob を上書きしないため。古い URL からの転送はしない。
- **ホスト → 事例**: proxy がホスト名からホスト名ラベル（`{label}.<TENANT_PARENT_DOMAIN>`、直下1階層のみ・`www` と `admin` は対象外。または `TENANT_HOST_ALIASES` の別名）を取り `/t/{label}` に書き換え、公開ページが `tenants/index.json`（`config.json` と同じ600秒で再検証。管理画面の保存で公開ページのキャッシュを消すが、`index.json` は Blob の CDN に最大60秒残るので、保存直後に開くと古い対応（公開に切り替えた直後なら 404）が最大10分残る）でラベルから slug を引く。ラベルで見つからなければ slug では探さない（あるラベルが別の事例の slug と同じとき取り違えるため）。登録の無いホストと `draft` の事例は 404（既定の事例には落とさない）。`ADMIN_ORIGIN` のホストのトップ（`/`）は `/admin` へ転送する。設定の不備は落とさずに無視し、インスタンスごとに1回ログに出す。公開設定 `config.json` が無いときだけ 404 にし、読めない・壊れているときはエラーにする（一時的な障害で 404 を ISR にキャッシュさせないため）。
- **cron の振り分け**: Vercel の cron は静的なので、`vercel.json` は `/api/cron/dispatch/{job}` だけを持つ。振り分け役は **DB に触らず** `tenants/index.json` から対象の事例を選び、`CRON_SELF_ORIGIN`（本番ドメイン）経由で事例ごとの作業ルート（`/api/cron/{job}?tenant={slug}`）を呼ぶ。1事例の失敗・遅延で他の事例が止まらず、全件の結果を返す（1件でも 200 以外があれば 502）。監視中でない事例（`draft`・終了日の翌日 00:00 JST 以降）は対象外で、Neon を起こさない。
- **ingest の時間差実行**: BirdXplorer API は重い検索を1回に2本受けるため、事例が同時に投げるとタイムアウトしやすい。ingest は **2分ごとの tick × 5枠**で回し、事例を slug 順に枠へ割り当てる（各事例は 10分ごと）。枠は分で決まるので cron が1分遅れても同じ枠に入る。ただし事例が監視を始める・終えると後ろの事例の枠がずれ、同じ事例の ingest が約2分間隔で2回呼ばれ得る。新しいクラスタを採番する ingest と reclassify は事例ごとの実行中の印（`app_state` の `lease:classify`。1文の条件付き upsert で取り、期限は maxDuration＋30秒）を共有し、取れなければ `classify-running` で skip する（重なると同じクラスタIDを二重に採番して名前を上書きし合うため）。
- **関連性判定**: 型ごとに `score`（0-100 の閾値）か `binary`（二値）。

---

## 1. 確定した設計判断

| 項目 | 決定 |
|---|---|
| 監視スコープ | 令和8年熊本地震（2026年7月28日 16:27・M7.1）に固定した単一イベントモニタ |
| 運営主体 | 一般社団法人コード・フォー・ジャパン。**ただしサイト上に運営主体の表示は行わない**（v1.1 の判断。ポリシーページを設けないため） |
| ホスティング | Vercel（**Proプラン契約済み** → cron の分間隔発火が可能） |
| ドメイン | v1 は Vercel のデフォルトドメイン（独自ドメインなし）。v2 は事例ごとに `{hostLabel}.<TENANT_PARENT_DOMAIN>`（親ドメインのワイルドカード。`docs/tenant-runbook.md` §3） |
| データストア | **Neon Postgres（唯一の真実）＋ Vercel Blob（公開用スナップショット・書き出し専用）**。§5 参照 |
| データ取得元 | BirdXplorer REST API（認証不要・§3参照） |
| 分類方式 | LLMによる動的クラスタ発見（固定タクソノミーなし） |
| クラスタ安定化 | 毎回の増分割当 ＋ **6時間ごと**の全件再編成 |
| 関連性フィルタ | LLMがスコア0-100を付与。**閾値60未満を除外**（ソフト除外）。評価軸は「今回の熊本地震に関係するか」であり、除外は"明確に無関係"な話題のみ（訂正の形でない地震関連情報も対象）（§4 Stage 1） |
| LLM | OpenRouter 経由の `google/gemini-2.5-flash-lite`（Google 直配信・structured outputs 対応・GA 済み。preview 系IDは無人運用中に消える恐れがあるため使わない）。recluster の統合だけ `google/gemini-3.8-flash`（§4 Stage 3） |
| レポート | 全自動生成・人手の確認なし・「AI生成」ラベル常時表示 |
| レポート更新 | 毎日 **15:00 JST**。日次ダイジェスト ＋ 累積レポートへの継ぎ足し |
| 公開範囲 | 完全公開 |
| バックフィル | 2026/07/28 13:00 JST 以降の全件 |
| 投稿者情報 | 匿名化。該当Xポストへのリンクのみ掲載 |
| ポスト本文 | 公開サイトには非表示。分類処理にのみ使用し永続化しない |
| 訂正・削除依頼の窓口 | **設置しない**（確定。受容リスクとして §8-8 に記録） |
| フロントエンド | `docs/design.md` に準拠 |

---

## 2. システム構成

### 2.1 データフロー

```
┌─ Cron 10分ごと ─────────────────────────────┐
│  /api/cron/ingest                           │
│    1. 監視期間全体のノートを取得            │
│    2. noteId で重複排除（notes の主キー）   │
│    3. LLM① 関連性スコア判定（閾値60）       │
│    4. LLM② 既存クラスタへ割当 or 新規提案   │
│    5. Postgres に保存                       │
│    6. Blob へスナップショット書き出し       │
└─────────────────────────────────────────────┘

┌─ Cron 1時間ごと ────────────────────────────┐
│  /api/cron/recluster                        │
│    LLM③ クラスタのマージ・リネーム整理      │
│  /api/cron/refresh-status                   │
│    直近7日分のノートの評価状態を再取得      │
└─────────────────────────────────────────────┘

┌─ Cron 毎日 15:00 JST（06:00 UTC）───────────┐
│  /api/cron/report                           │
│    LLM④ 過去24時間の日次ダイジェスト生成    │
│    LLM⑤ 累積レポートに継ぎ足し              │
│    Blob reports/ 配下に書き出し             │
└─────────────────────────────────────────────┘

[Frontend] Blob の JSON を fetch（ISR revalidate 600s）
```

### 2.2 Cron 設定

Vercel Pro のため分間隔の発火が可能。cron 定義は **UTC 指定**である点に注意。

| ジョブ | schedule (UTC) | 意味 |
|---|---|---|
| `ingest` | `*/10 * * * *` | 10分ごと |
| `recluster` | `5 */6 * * *` | 6時間ごとの5分（統合は1回2〜3セントかかり、少しずつしか進まないため） |
| `refresh-status` | `35 * * * *` | 毎時35分（recluster と衝突させない） |
| `report` | `0 6 * * *` | 15:00 JST |

> v2: 上表の4ジョブは `vercel.json` では `/api/cron/dispatch/{job}` を叩く形に変わった（ingest は `*/2`、Searchlight 系の2ジョブが追加）。振り分けと時間差は v2 の改訂を参照。

**HTTP メソッドは `GET`。** Vercel cron は登録した path を GET で叩き、メソッドは指定できない。ルートハンドラが `POST` しか公開していないと 405 が返り、ジョブは一度も発火しない（v1.1 で修正）。4ルートとも `GET` を本体とし、手動実行・デバッグ用に `POST` を同じ処理へ割り当てている。

全エンドポイントは `Authorization: Bearer ${CRON_SECRET}` で保護し、Vercel cron 以外からの実行を弾く。Vercel は `CRON_SECRET` 環境変数が設定されていれば cron リクエストにこのヘッダを自動で付与する。手動実行は次のようにする。

```bash
curl -sS -H "Authorization: Bearer $CRON_SECRET" https://<deployment>/api/cron/ingest
```

---

## 3. BirdXplorer API

**ベースURL**: `https://dev.api-birdxplorer.code4japan.org`
**認証**: 不要（OpenAPI に `securitySchemes` の定義なし）
**レート制限**: 文書化されていない。実測では観測されなかった（§9）が、負荷下の挙動は不明なため指数バックオフを実装する

### 3.1 使用エンドポイント

#### `GET /api/v1/data/search` — メインの取得経路

| パラメータ | 使用値 |
|---|---|
| `note_includes_text` | `熊本` / `地震` / `津波`（配列で複数指定） |
| `note_search_mode` | `or` |
| `post_includes_text` | `熊本` / `地震` / `津波`（別クエリ。§3.2.1） |
| `post_search_mode` | `or` |
| `language` | `ja` |
| `note_created_at_from` | `MONITOR_START_AT` 固定（**以上**、inclusive）。§3.2 |
| `note_created_at_to` | 省略（最新まで） |
| `sort_field` | `note_created_at` |
| `sort_order` | `desc`（打ち切り時に古い側を捨てるため。§3.2） |
| `limit` | `1000`（上限） |
| `include_total` | `false`（COUNTをスキップして高速化） |

`note_includes_text` と `post_includes_text` は同一リクエストに混在させず、note と post は別クエリとして投げ、`noteId` で和集合を取る（§3.2.1）。

レスポンスは `SearchResponse`。`data[]` は `SearchedNote`（`post` を内包）、`meta.next` に次ページURLが入る。

#### その他

- `GET /api/v1/data/search/count` — 件数のみ取得（監視・ヘルスチェック用）
- `GET /api/v1/data/notes?note_ids=...` — 既存ノートの評価状態を再取得（§4 Stage 6）
- `GET /api/v1/system/ping` — 疎通確認

### 3.2 取得範囲（カーソルを使わない理由）

`note_created_at_from` と `note_created_at_to` は**どちらも inclusive** である（OpenAPI は `_to` を exclusive と記述しているが誤り。§9.1 #1）。値は epoch ミリ秒。

**ingest は毎回 `from = MONITOR_START_AT` で監視期間全体を取得し直す。差分取得のためのカーソルは持たない。**

当初は「最終処理済みノートの `createdAt`」をカーソルとして `app_state` に保持し、差分だけを取得していた。これは**上流が `note_created_at` の昇順にノートを公開する**という前提に立っていたが、この前提は成り立たない。BirdXplorer は、カーソルが既に通り過ぎた時刻の `createdAt` を持つノートを後から追加してくる。単調前進するカーソル（後退させない設計だった）ではそれらが永久に取得対象外になる。

2026-08-01 に実測したところ、検索条件に合致する457件のうち **118件（26%）が未取込**だった。日別の取りこぼし率は 7/28 が 51%、7/29 が 28%、7/30 以降が数%で、カーソルが先行してからの経過時間が長い日ほど深刻という、この仮説どおりの分布を示した。

全期間の再取得ならこの取りこぼしは原理的に起こらない。単一イベントモニタで総数が API の1ページ上限（1000件）に収まる規模であり、追加コストは10分ごとに1リクエスト（実測約1.3秒）にすぎない。既存ノートは `filterUnseen`（`notes` の主キー照合）が弾くため、LLM 分類に回るのは従来どおり新規ノートだけで、費用も変わらない。

**取得は新しい順（`sort_order=desc`）で行う。** カーソルを廃した以上、`limit × maxPages`（現在 1000×20 = 2万件）を超えたときに「どちら側を捨てるか」がそのまま安全性を決めるためである。`desc` なら捨てるのは最も古い裾で、そこは既に `notes` に入っている部分にあたる。`asc` だと逆に新着側へ永久に到達できなくなり、取り込みが静かに全停止する（次回実行が続きを拾うという救済がカーソル廃止で失われている）。なお超過状態では、上で述べた「古い `createdAt` の後追い追加」のうち直近2万件の外に落ちるものを拾えなくなる。`truncated` は `job_runs` に記録しているので、立った場合は `maxPages` 不足のサインとして扱う。

同一ミリ秒に複数のノートが存在しうる問題や、`from` の境界が inclusive か exclusive かという問題も、**`noteId` による重複排除**が一括して吸収する。境界の扱いを API の仕様に依存させない方針は変えていない。

### 3.2.1 note と post を別クエリで取得する理由

「ノート本文にキーワードは無いが投稿本文にはある」ノートを取り込むため、`post_includes_text`
でも検索する。ただし API は note 条件（`note_includes_text`）と post 条件（`post_includes_text`）を
内部で **AND 結合**する（BirdXplorer common storage の `_apply_filters`）。両者を同一リクエストに
渡すと「note にも post にも両方含む」ものだけに絞られてしまう。

したがって `searchNotes` は note-mode と post-mode を**別々のクエリ**として投げ、`noteId` で
重複排除した**和集合**を返す。dev 実測（2026-08-02, 監視期間全体・ja）は次のとおり:

| クエリ | 件数 |
|---|---|
| note_includes_text のみ | 509 |
| post_includes_text のみ | 554 |
| 両方指定（AND） | 328 |

和集合 = 509 + 554 − 328 = 735。素朴に両方を1リクエストに渡すと 328 に縮小する（181件を失う）。

post-mode は「投稿がキーワードを含むノート」を返すが、その投稿が BirdXplorer の DB に
存在するノートに限られる（post 未取得のノートは拾えない）。これは受容する既知の制約である。

### 3.3 レスポンスから使うフィールド

| パス | 用途 |
|---|---|
| `noteId` | 主キー・重複排除 |
| `summary` | ノート本文（**表示する**） |
| `createdAt` | タイムライン集計（ms epoch） |
| `currentStatus` | 評価状態バッジ |
| `helpfulCount` / `notHelpfulCount` / `rateCount` | 評価数 |
| `post.link` | **使用しない・保存しない**。実測では `https://x.com/{投稿者の表示名}/status/{postId}` の形式で返り、投稿者の表示名（本名を名乗るアカウントも実在）が URL に埋め込まれるため、匿名化方針（§1）に反する。表示名に `/` を含む個体もあり、その場合はリンクとして壊れる。`postUrl` は `postId` のみから `https://x.com/user/status/{postId}` として組み立てる（§6） |
| `post.impressionCount` | 拡散規模の指標 |
| `post.text` | 分類にのみ使用。**永続化しない** |
| `post.xUser.*` | 一切使用しない・保存しない |

---

## 4. LLMパイプライン

すべて OpenRouter 経由。**JSON Schema 指定がプロバイダ側で無視される場合がある**ため、全ステージで出力のスキーマ検証を行い、失敗時は `retry_queue` テーブルに退避して次回再試行する。

### Stage 1 — 関連性判定（増分・バッチ）

なお収集対象にはノート本文ヒット分に加えて投稿本文ヒット分（§3.2.1）も含まれる。
いずれも同じ Stage 1 の関連性判定を通るため、投稿本文経由で増えるノイズもここで弾かれる。

```
in : { noteId, summary, postText }[]
out: { noteId, relevance: 0-100, reason: string }[]
```

**スコアが測るのは「今回の熊本地震に関係するか」であり、「誤情報を"訂正"しているか」ではない。**

今回の熊本地震に関係する内容であれば、訂正の形をとっていなくても（被害報告・安否・義援金の案内、時系列や事実関係の指摘、地震絡みの政治的論評、別災害の映像が今回のものと誤って紐付けられた件への言及など）すべて対象に含める。除外するのは、地震と**明確に無関係**で、たまたま「熊本」「地震」の語を含むだけの話題（医療デマ、アニメのAI生成判定、地震と無関係な政治・統計の話題など）のみである。

> 「訂正」の形式を要求する狭い基準では、被害報告や安否確認のような訂正の形でない地震関連情報まで取りこぼす。キーワード検索（熊本 / 地震 / 津波）だけでは無関係ノートが大量に混入するためこのステージは必須だが、判定軸を厳密にしすぎてもモニタの目的（地震周辺の情報を幅広く記録すること）を損なうため、迷う場合は残す方向に倒す。

**閾値60**。60未満は `excluded: true` を立てるが**データからは消さない**。管理用の別ビュー（`?showExcluded=1`）で一覧・スコア・理由を確認でき、閾値のチューニング検証に使う。

**分類失敗ノートの扱い**: Stage 1 または Stage 2 が失敗したノートは、**破棄せず「未分類プレースホルダ」として `notes` に保存する**（`classified_at = 0`、`excluded = true`、再試行待ちであることを `exclude_reason` に記録）。これにより `summary` が Postgres に残るため、再試行時に API を再取得せず DB から再分類できる。`upsertNotes` は `classified_at = 0` を番兵として扱い、既存の分類結果を上書きしない。

分類に失敗したノートも `notes` にプレースホルダとして残るため、次回以降の取得で `filterUnseen` に弾かれ、再分類は `retry_queue` 経由でのみ行われる。取得範囲は分類の成否に一切影響されない（§3.2 のとおり毎回全期間を取り直すため）。

なお再試行時には `post.text` が既に存在しない（永続化しない設計のため）。したがって再分類は初回よりわずかに精度が落ちる。これは本文を保存しないという判断の受容コストである。

**重要**: `postText` は分類精度に必要なため LLM への入力には使うが、**処理後に破棄し公開Blobには書き込まない**。Vercel Blob は既定で公開読み取り可能なため、UIで非表示にするだけでは本文が外部から取得できてしまう。

### Stage 2 — クラスタ割当（増分）

```
in : 既存クラスタ一覧（id / name / description）+ 新規ノート
out: { noteId, clusterId } | { noteId, newCluster: { name, description } }
```

### Stage 3 — 再編成（6時間ごと）

```
統合 in : 全クラスタの id・名前・説明・件数・ノート2件の冒頭120字
     out: { merge: [{ from: [ids], into: id }] }
改名 in : 改名の候補（最大10本）+ 各クラスタの代表ノート5件
     out: { rename: [{ id, name, description }] }
```

統合と改名は別々に問い合わせる。1回に全クラスタと代表ノートを送っていた頃は、157本で入力 64K トークン・出力が 65K の上限で切れて毎回失敗した（2026-12-03 熊本試験）。

- **統合の制約**: モデルの提案から次の操作を丸ごと落とし、残りの操作は適用する。1回の中の連鎖・循環になる操作、前回までに他を吸収したクラスタを統合元に含む操作（実行をまたぐ連鎖。沖縄試験で 134 本が深さ4で1本に統合された）、統合後に全体の 25% を超える操作（全体が 200 件未満のうちは見ない）。実在しないIDと自分自身への統合はそのIDだけ読み飛ばす
- **改名の候補**: 今回他を吸収したクラスタと、前回名前を確かめたとき（`clusters.named_note_count`）から 1.5 倍以上に増えたクラスタを、件数の多い順に10本まで。新しいクラスタは割当（Stage 2）で名前が付くので、件数の記録が無いうちは候補にせず、次の recluster で今の件数を記録する（0件のうちは記録しない）。改名の問い合わせが失敗した回は候補の記録を進めない。統合先が改名の失敗や10本の上限で見直されなかったときは記録を 0 にし、見直されるまで候補に残す
- 統合だけは分類より上のモデル（`MERGE_MODEL`、gemini-3.8-flash）を使う。2026-12-04 の試験で gemini-2.5-flash-lite は名前が少し似ているだけの噂を統合した（イオンモール爆発と政党の寄付金流用など）。上のモデルは統合が少ないが誤りが無かった。過剰統合は分割されたままより害が大きいので精度を取る
- 統合が失敗しても改名は進める。どちらも出力が上限で切れたら（`finish_reason=length`）聞き直さない

**クラスタIDは永続**。マージ時も元IDを削除せず `aliasOf` を設定する。IDを振り直すと時系列グラフの色分けが毎回ジャンプして履歴が読めなくなる。

### Stage 4 — 日次ダイジェスト（15:00 JST）

過去24時間（前日15:00〜当日15:00）のノートとクラスタから Markdown を生成。**確定後はイミュータブル**。

### Stage 5 — 累積レポート更新（15:00 JST）

前日の累積レポート本文 ＋ 当日ダイジェスト → 統合した Markdown を生成し上書き。

### Stage 6 — 評価状態のリフレッシュ（LLM不使用・1時間ごと）

コミュニティノートは作成直後だと `currentStatus` が `null`、評価数がすべて0である。10分ごとの取得だけでは**全ノートが永久に「未評価」のまま固定される**。

直近7日分のノートIDを `GET /api/v1/data/notes?note_ids=...` でまとめて再取得し、`currentStatus` / `helpfulCount` / `notHelpfulCount` / `rateCount` を上書きする。分類結果（`clusterId` / `relevance`）は再計算しない。

`impressionCount` はこのエンドポイントのレスポンスに `post` が含まれないため更新できず、ingest 時の初回値で固定される（§9.1 #9）。ノートが後から拡散しても値は追随しない。

---

## 5. ストレージ設計

**Neon Postgres を唯一の真実とし、Vercel Blob は公開用スナップショットの書き出し先とする。** Blob 上での read-modify-write は成立しないため（§5.3）、状態管理には使わない。KV / Upstash は使用しない。

### 5.1 Neon Postgres（唯一の真実）

スキーマは [`migrations/`](../migrations/) の連番ファイルを古い順に適用した結果が正典。`001_init.sql` が基本形、`006_tenants.sql` が `tenants` テーブルの追加と全テーブルの `tenant_id` 化（主キー付け替え）。`migrate()` は適用済みを `schema_migrations` に記録し、1回しか流さない。

| テーブル | 内容 |
|---|---|
| `notes` | 全ノート（除外分を含む）。`note_id` を主キーとし、**重複排除は主キー制約が担う** |
| `clusters` | クラスタ定義。行は削除せず、マージ時は `alias_of` を立てる |
| `app_state` | 小さな状態の汎用置き場。現時点で利用中のキーは無い（旧 `cursor:last_note_created_at` は §3.2 のとおり廃止） |
| `retry_queue` | LLM出力のパース失敗ノートの再試行キュー（`attempts` で試行回数を保持） |
| `job_runs` | 各ジョブの最終実行時刻・処理件数・エラー |
| `tenants` | 事例（v2）。slug・型・状態・設定（jsonb。URL の `hostLabel` を含み、一意索引あり）・上書き（jsonb）・Searchlight 停止時刻 |

上の表のテーブルはいずれも v2 で `tenant_id` を持つ。

重複排除は `notes` の主キー制約が担うため、別途セットで管理する必要はない。分類に失敗したノートは `notes` に入らないため次回の取得対象に自然に戻る（これが意図した再試行経路である）。

時刻はすべて epoch ミリ秒の `bigint` で保持する。BirdXplorer API が epoch ms を返すため、変換をデータ層の1箇所に閉じ込める意図。

### 5.2 Vercel Blob（公開用スナップショット・書き出し専用）

Postgres の内容から生成される派生物であり、**サーバ側から読み戻さない**。フロントエンドのみが読む。

Blob store は **public アクセス**で作成する必要がある。アクセスモードは store 作成時に固定され後から変更できないため、private で作ってしまった場合は作り直すしかない。

| パス | 内容 | 更新頻度 |
|---|---|---|
| `data/notes.json` | 全ノート（除外分を含む） | 10分 |
| `data/timeline.json` | 30分ビン集計（フロント用に事前計算） | 10分 |
| `data/clusters.json` | クラスタ定義 | 10分 |
| `reports/daily/YYYY-MM-DD.md` | 日次ダイジェスト（**イミュータブル**） | 日次 |
| `reports/cumulative.md` | 累積レポート（上書き） | 日次 |

**v2 のレイアウト**: 上表のパスはすべて `tenants/{slug}/` 配下に置く（`tenants/{slug}/data/notes.json`、`tenants/{slug}/reports/daily/…` など。`data/cross-posts.json` も同様）。事例ごとの公開設定は `tenants/{slug}/config.json`（秘密・内部値を含めない）、事例一覧は `tenants/index.json`（`publishTenant` が全事例から作り直す）。Blob は URL を知れば誰でも読めるので、`draft` の事例は `config.json` を書かず（公開中から戻したら消す。どの事例の公開でも全下書きの残りを消すので、この仕組みより前の下書きも次の保存で消える。消すのは設定だけで、公開中に書いた `data/*`・`reports/*` は残る）、`index.json` にもホスト名ラベルを載せない（slug・状態・監視期間・Searchlight の有無と停止済みかだけ。dispatch が Searchlight の停止判断に使う）。slug は Blob のパスに、ホスト名ラベルはサブドメインに埋め込まれるため、どちらも `src/lib/tenant/slug.ts` の規則で検証する。

**サーバ側で Blob を読み戻す例外は2つだけ**: 日次レポート cron（累積レポートへの継ぎ足し。`src/app/api/cron/report/route.ts`）と、dispatch が使う `tenants/index.json`。後者は監視中でない事例のために DB を起こさないための選択で、常に最新が要るので ISR キャッシュを通さず読み、無い・読めない・壊れているときは例外にする（空として扱うと全事例の cron が黙って止まる）。最初の事例を作るまでは無いので dispatch は 500 になる。公開ページも `tenants/index.json` をホスト名ラベル → slug の対応表として読むが、これは `config.json` と同じく公開スナップショットの読み手であり（ISR で600秒ごとに再検証）、書き込み側の読み戻しではない。

日次ダイジェストは確定後に書き換えない。累積レポートが継ぎ足しで劣化しても、一次記録はここに残る。永続URL `/report/2026-07-29` として公開する。

Blob を残す理由は2つある。ISR との組み合わせで静的配信できるため安価かつ高速であること、そして**運用終了後に Neon を停止してもサイトが静的アーカイブとして生き続ける**こと。

### 5.3 Blob を真実にできない理由（実地確認済み）

- Vercel Blob は同一パス名への上書きが **CDN に伝播するまで最大60秒**かかる。公開 blob には即時読み取りの手段がない（private blob の `get({ useCache: false })` に相当するものがない）
- `cacheControlMaxAge` の**既定値は1ヶ月**。明示的に短く設定しない限り、更新は事実上フロントエンドに届かない
- 公式ドキュメント自身が「blob はイミュータブルなものとして扱うこと」を推奨しており、10分ごとに書き換える JSON の置き場としては設計意図に反する

したがって書き出し時には更新頻度に見合った `cacheControlMaxAge` を明示的に設定する。日次レポートは確定後に変わらないため長期キャッシュでよい。

---

## 6. データモデル

実装は `src/lib/types.ts` が唯一の定義。

```ts
type Note = {
  noteId: string;
  postId: string;
  createdAt: number;          // epoch ms
  summary: string;            // ノート本文（表示する）
  postUrl: string;            // postId のみから組み立てる（https://x.com/user/status/{postId}）。post.link は使わない

  // 評価状態（Stage 6 で定期更新）
  currentStatus: 'NEEDS_MORE_RATINGS'
               | 'CURRENTLY_RATED_HELPFUL'
               | 'CURRENTLY_RATED_NOT_HELPFUL'
               | null;
  helpfulCount: number;
  notHelpfulCount: number;
  rateCount: number;
  impressionCount: number | null;
  statusRefreshedAt: number;

  // 分類結果
  relevance: number;          // 0-100
  excluded: boolean;          // relevance < 60
  excludeReason: string | null;
  clusterId: string | null;
  classifiedAt: number;
  classifierVersion: string;  // 再分類の判定用。型の版（プロンプト改訂で上げる）に、事例の上書き（Stage1/2 が使う taxonomy 項目・判定方式・score 方式のしきい値。recluster 専用の項目は除く）が型の既定と違えばそのハッシュを付ける
};

type Cluster = {
  id: string;                 // 永続 ("c_001")
  name: string;
  description: string;
  colorIndex: number;         // パレット添字（0-9）
  createdAt: number;
  aliasOf: string | null;     // マージ先
};
```

**保存しないフィールド**: `post.text` / `post.xUser.*`（`name` / `userId` / `profileImage` / `followersCount` / `followingCount`）/ `post.link`。`post.text` は分類時にメモリ上でのみ扱う。`post.link` は投稿者の表示名を URL に含む（実測。§3.3参照）ため使用も保存もしない。`postUrl` は `postId` のみから組み立てる。

---

## 7. フロントエンド

デザインの詳細は `docs/design.md` を参照。データ供給に関する要件のみここに記す。

- Blob の3ファイル（`notes` / `timeline` / `clusters`）と Markdown 2種を fetch
- ISR、`revalidate: 600`（10分）
- クラスタ定義は `clusters.json` から動的に構築する（ハードコード禁止）
- 除外ノートは既定で非表示。`?showExcluded=1` で閲覧できる管理ビューを用意
- レポートは Markdown をレンダリング。冒頭に生成時刻と「AI生成」の明示を固定表示
- `/report/YYYY-MM-DD` で日次ダイジェストを個別閲覧可能に

---

## 8. 既知のリスク

| # | リスク | 緩和策 |
|---|---|---|
| 1 | **累積レポートのドリフト**（継ぎ足しによる伝言ゲーム。誤りが混入すると以降ずっと運ばれ、再要約のたびに歪む） | 日次ダイジェストをイミュータブル保存し一次記録とする。累積側が壊れても復元可能 |
| 2 | **無検証公開**（人手のチェックがない） | 手動で該当日次を差し替えられる管理パスを用意 |
| 3 | **匿名化の限界**（Xリンク併記のため1クリックで特定可能。匿名化は速度制限にすぎない） | **緩和策なし。設計判断として受容する。** v1.0 では「ポリシーページに理由を記載する」ことを緩和策としていたが、v1.1 でポリシーページ自体を設けない判断をしたため、この限界はサイト上のどこにも記載されない（本文書にのみ記録する） |
| 4 | **dev エンドポイントへの依存**（本番エンドポイントは存在せず、`dev.` サブドメインのみが稼働。SLA・データ保持・予告なき停止のリスクがある。§9参照） | 取得失敗時に前回データを配信し続けるフォールバックを実装（必須要件） |
| 5 | **レート制限が未文書化** | 指数バックオフ、`include_total=false`、10分間隔の遵守。429 を検知したら間隔を自動延長 |
| 6 | **評価状態の陳腐化** | Stage 6 のリフレッシュジョブで直近7日分を更新する。それより古いノートの評価状態は取得時点の値で固定される。**UIへの注記は設けない**（設計判断。制約は本文書にのみ記録する） |
| 7 | LLM出力のパース失敗・API障害 | スキーマ検証＋リトライキュー。失敗内容は `job_runs` テーブルに記録し、Vercel のランタイムログで追跡する（外部通知はなし） |
| 8 | 無検証・完全公開でありながら、誤分類やレポートの誤りを外部から指摘する経路が存在しない | **GitHub Issues（`codeforjapan/kumamoto-earthquake-dashboard`）を訂正・削除依頼の窓口とし、フッタに常時掲示する**（v1.1 で追加。それ以前は「緩和策なし・受容リスク」としていた）。窓口が機能する前提としてリポジトリを公開し Issues を有効にしておく必要がある。なお、これが事後対応であり公開前検証を意味しない点はサイト上では説明しない（ポリシーページを設けないため。レポート内の「AI生成・人手検証なし」の明示が唯一の手掛かりとなる） |
| 9 | **コミュニティノートを「誤情報の証拠」として提示してしまうリスク**。収集対象には評価不足・有用でないノートも含まれるため、サイト名やUI文言が断定的だと、元投稿を虚偽と認定したことになり、投稿者に対する不当な扱いになる | サイト名・見出し・フッタから断定表現を排する（v1.1）。加えて「ノートが付いていることは元の投稿が誤りであることを意味しない」旨をヘッダに固定表示し、グラフより前に必ず読める位置に置く。**この注記は緩和不可の要件であり、実装を変更しても外してはならない** |

---

## 9. API の実測挙動とデータ量

本番用の BirdXplorer API エンドポイントは存在しない。`api-birdxplorer.code4japan.org` / `api.birdxplorer.org` / `birdxplorer.org` はいずれも DNS 解決せず、OpenAPI が例示するホスト（`birdxplorer.onrender.com`）も 404 を返す死んだデプロイである。稼働しているのは `dev.` サブドメインのみで、SLA は存在しない。**したがって、取得失敗時に前回データを配信し続けるフォールバック（§8-4）は任意ではなく必須要件である。**

レート制限は実測では観測されなかった。`/search/count` への15回連続および10回並列のリクエストはすべて 200 を返し、429 も `Retry-After` / `X-RateLimit-*` 系ヘッダーも一度も現れなかった。並列時にレイテンシは最大 4.6 秒まで劣化するがエラーにはならない。負荷下での挙動は未検証のため、指数バックオフは実装する。`limit=1000`（スキーマ上の上限、`1001` は 422）は約 1.3 秒で応答する。

リポジトリは CfJ organization 配下に置く。

### 9.1 API の実測挙動（OpenAPI の記述と異なる点）

実装はこちらに従う。

| # | 実測 | OpenAPI / 本仕様書の記述 |
|---|---|---|
| 1 | `note_created_at_to` は **inclusive** | exclusive（"older than"）と記載。§3.2 の記述は誤り |
| 2 | 日付フィルタの単位は epoch **ミリ秒**。`minimum` はサーバ側で強制されず、単位を誤ると**無言で**空結果になる | `limit` の `maximum` のみ 422 で弾かれる |
| 3 | 未知・誤記のクエリパラメータは**無言で無視**される | — |
| 4 | `/api/v1/data/notes` は `/data/search` と**別のパラメータ名**を使う（`created_at_from` 等） | — |
| 5 | `SearchedNote.post` は `postId` が非空でも **`null` になりうる** | 常に存在するかのような記述 |
| 6 | `meta.next` / `meta.prev` は **`http://`** の絶対URL（リダイレクトされる）。https へ書き換えて使う | — |
| 7 | `note_excludes_text` / `post_excludes_text` は単一文字列（`_includes_text` は配列）で非対称 | — |
| 8 | 複数キーワードは**繰り返しクエリパラメータ**で指定する（`note_includes_text=熊本&note_includes_text=地震`） | 「配列で複数指定」 |
| 9 | `/api/v1/data/notes` のレスポンススキーマに **`post` が含まれない**。したがって **`impressionCount` は Stage 6 でリフレッシュできない** | §4 Stage 6 は `impressionCount` も上書きすると記載 |

**#9 の帰結**: `impressionCount` は `ingest` 時に取得した初回値で固定される。ノートが後から拡散しても値は追随しない。§8-6（評価状態の陳腐化）と同種の制約であり、同様に **UIへの注記は設けない**（設計判断。制約は本文書にのみ記録する）。他の評価フィールド（`currentStatus` / `helpfulCount` / `notHelpfulCount` / `rateCount`）は `/data/notes` から取得できるため Stage 6 で正常に更新される。

### 9.2 データ量の実測

- キーワード（熊本 / 地震 / 津波、OR、`language=ja`）の全期間一致件数: **8551件**
- うち 2026-07-28 04:00 UTC 以降: **97件**（バックフィル対象）
- 最新20件の抽出では **100% が `currentStatus: null` かつ `rateCount: 0`**。§4 Stage 6（評価状態のリフレッシュ）の前提が正しいことを裏付ける
- 日付境界のない全文 OR 検索は `limit=5` でも 19.4 秒かかる。**日付フィルタを必ず併用する**

---

## 10. 環境変数

`.env.example` を参照。監視期間・キーワード・閾値は環境変数ではなく事例設定（`tenants`）が持つ（v2 で `MONITOR_*` と `RELEVANCE_THRESHOLD` は廃止）。

```
BIRDXPLORER_API_BASE=https://dev.api-birdxplorer.code4japan.org
OPENROUTER_API_KEY
OPENROUTER_MODEL              # Gemini 廉価モデル
CRON_SECRET
CRON_SELF_ORIGIN              # 振り分け役が作業ルートを呼ぶ先（本番のカスタムドメイン）
BLOB_READ_WRITE_TOKEN
DATABASE_URL                  # Neon Postgres（プーラ接続文字列）
TENANT_PARENT_DOMAIN          # {hostLabel}.<親ドメイン> で事例を引く
TENANT_HOST_ALIASES           # ホスト名 → ホスト名ラベルの別名（JSON）
SEARCHLIGHT_*                 # 任意
ADMIN_EMAILS                  # 管理画面（/admin）に入れるメール。カンマ区切り。空なら誰も入れない
ADMIN_ORIGIN                  # 管理画面でログインできる唯一の origin（他ホストは同じパスへリダイレクト）
AUTH_SECRET                   # Auth.js のセッション署名鍵（openssl rand -base64 32）
AUTH_GOOGLE_ID                # Google OAuth クライアント
AUTH_GOOGLE_SECRET
```

管理画面の `ADMIN_*` / `AUTH_*` は Google ログインのためのもので、設定手順は `docs/tenant-runbook.md`。

---

## 11. 実装ステップ

1. API 疎通確認とレート制限の実測（`/api/v1/system/ping`、`/search/count`）
2. 専用のバックフィルスクリプトは作らない。`ingest` は毎回 `MONITOR_START_AT` から全期間を取得する（§3.2）ため、**どの実行もそのままバックフィルを兼ねる**。仮に1回で終わらなくても `searchNotes` の `truncated` フラグで打ち切り、次回実行が残りを拾う。専用スクリプトを別に持つと同じロジックが二重になり、片方だけ腐る。1回の分類は50件までで、未分類のうち**古い順**に選ぶ。先に分類したノートがクラスタの粒度を決めるため、遡り分を新しい順に処理すると発生直後の具体的な噂が後発の包括的なクラスタに吸収される（2026-10-29 熊本再現試験で実測）。代わりに遡り分類が終わるまで新着の分類は待たされる
3. `/api/cron/ingest` — 全期間取得・重複排除・スキーマ検証・リトライ機構
4. `/api/cron/refresh-status`
5. `/api/cron/recluster` — 直近の ingest が分類を繰り越している間（遡り分類中）と、直近の ingest が失敗している間（繰り越しの有無が分からないため。ノートの書き込み後に失敗する回もあり、その間もクラスタは増えるが統合は失敗が直るまで止まる）は統合しない。遡り中は毎時数百件分の新クラスタが増え、毎時統合すると（当時は毎時。今は6時間ごと）統合先へさらに統合が連鎖して1本に膨らむ（2026-10-30 熊本再現試験で 124 本が1本に吸収され 57% が集中）。改名の判断材料に渡す代表ノートは直近ではなく期間全体から等間隔に選ぶ（直近だけだと大きなクラスタが最近の少数派の話題で改名される）
6. `/api/cron/report`（日次＋累積）
7. フロントエンド実装（`docs/design.md` に準拠）
8. ~~ポリシーページ（匿名化方針・AI生成の明示・データ出典）~~ — **v1.1 で取りやめ。ページは作らない**（§8-3・§8-8 参照）。AI生成の明示のみ、レポートセクション内の常時表示として残す（§7）
9. 8/31 の自動停止処理（v2: 事例設定の `monitorEndDate` の翌日 00:00 JST 以降は dispatch が対象にしない。Searchlight の収集停止は `searchlight-stop` が事例単位で行う）
10. （v2）事例の作成・更新: `pnpm exec tsx --env-file=.env.local scripts/tenant-upsert.ts <file.json>`。検証 → `migrate()` → `upsertTenant` → `publishTenant`。`searchlight_stopped_at` は topic の差し替え・終了日の延長・`ended` からの再開でだけ消え、停止の記録が無いまま topic を外す・差し替える変更は拒否する（runbook §4）。JSON の雛形は `tenants/examples/`。手順は `docs/tenant-runbook.md`

---

*本仕様書は 2026-07-29 時点の合意内容と OpenAPI 仕様の実地確認に基づく確定版。実装中の設計変更が生じた場合は本文書を改訂すること。*
