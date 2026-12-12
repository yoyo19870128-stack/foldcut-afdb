# FoldCut — AFDB 結構裁切

上傳 Foldseek 的 AFDB 搜尋結果，自訂篩選門檻，取得經序列核對、對齊區間裁切與同物種去冗餘的 PDB ZIP。介面採繁體中文，提供篩選預覽、逐筆進度、失敗重試與工作接續。

本儲存庫可獨立在本機執行，或部署到 Cloudflare Workers + R2；不需要 ChatGPT Sites。GitHub 儲存程式碼與執行檢查，**GitHub Pages 本身無法執行此下載與儲存後端**。

## 快速開始

需要 Node.js 22.13 以上、npm，以及用於 ZIP 測試的 Python 3。請使用儲存庫的 lockfile 安裝已鎖定的套件版本。

```sh
git clone https://github.com/yoyo19870128-stack/foldcut-afdb.git
cd foldcut-afdb
npm ci
npm run dev
```

開啟終端顯示的本機網址。Cloudflare Vite plugin 會在本機執行 Worker 並模擬 R2；本機開發不需要先建立雲端 bucket。本機與正式環境資料分開，`.wrangler/` 不應提交至 Git。[Cloudflare 本機 R2 說明](https://developers.cloudflare.com/r2/local-development/)

## 使用流程

1. 上傳 `.m8`、`.tsv` 或 `.txt` 結果，或按「載入範例」。
2. 調整 Probability、query coverage、最短裁切長度與去冗餘設定，查看即時預覽。
3. 按「開始處理」，保持頁面開啟。最多同時處理三筆模型。
4. 完成後下載 PDB ZIP；失敗項目可查看原因並重試，成功項目會重用已完成結果。
5. 下載並確認後，可用「清除工作」刪除該工作的伺服器暫存。

工作 ID 與隨機存取憑證保存在目前分頁的 `sessionStorage`。可暫停或重新整理後接續；關閉分頁、換瀏覽器或清除儲存資料後，不保證能找回工作。關閉網頁不會啟動背景批次處理；已送出的伺服器請求可能仍會完成。

## 支援的 Foldseek 檔案

輸入需為 tab 分隔文字，包含明確的 AFDB 模型版本與完整目標序列。支援 Foldseek 網站完整 **21 欄無表頭結果**，或具有下列必要欄位的表頭 TSV：

```text
query  target  prob  qstart  qend  qlen  tstart  tend  tlen  tseq
```

上述欄位之間實際須使用 tab。另可提供 `taxid`、`taxname`；常見別名如 `probability`、`target_sequence`、`species` 亦可辨識。

- `target` 例如 `AF-P12345-F1-model_v6`，需含 accession、fragment 與版本。
- `tseq` 必須是完整、無 gap 的目標序列，長度等於 `tlen`；不能只放對齊片段。
- 一般 12 欄結果缺少此流程所需資料，無法直接使用。
- 可包含多個 query；每個 query 分開去冗餘。
- 非 AFDB 或不合法資料列會附行號與原因略過；缺少必要表頭會直接提示錯誤。

公開範例只使用三筆公開 AFDB 目標的序列與分類資訊，搭配 `demo_query`、人工設定的對齊欄位與 Probability。它是可執行的**示範輸入，不是真實研究查詢的搜尋得分或統計證據**，也不包含原研究查詢序列。

## 預設值與限制

| 設定 | 預設值 |
| --- | --- |
| 最低 Probability | 0.95 |
| 最低 query coverage | 0.70 |
| 最短裁切長度 | 80 個殘基 |
| 單次最多模型數 | 1,000 |
| 去冗餘模式 | 同物種近似去冗餘（`near`） |
| Matching-block similarity | 0.90 |
| 較短序列覆蓋率 | 0.95 |
| 長度比 | 0.70 |

單一檔案上限 **25 MiB**，最多解析 **5,000 筆資料列**；篩選並合併相同輸入後，單次最多處理 **1,000 個模型**。超過設定上限會要求調整門檻或拆分檔案，不會默默截取前 N 筆。每份來源 PDB 上限 **8 MiB**，保留 PDB 的**未壓縮總量**上限 **1 GiB**；後者不是 ZIP 壓縮檔大小上限。瀏覽器需將下載結果接收為 Blob，大型 ZIP 仍受裝置記憶體限制。

## 裁切與去冗餘規則

僅下載輸入指定的 AFDB fragment 與模型版本。版本不存在時列為失敗，不會改用最新版。下載後先核對來源 PDB 的完整 Cα 序列與輸入 `tseq`、`tlen`，再按 `tstart–tend` 的 **1-based、包含兩端點的 Cα 順序索引**裁切，保留所選殘基的全部原始 `ATOM` 記錄、座標與編號。

去冗餘只比較同 query、同分類群組的成功片段；分類優先使用 taxid，缺少時使用有效物種名稱，未知來源逐筆獨立。可選 `none`、`exact` 或 `near`。近似去冗餘採與 Python `difflib.SequenceMatcher(autojunk=False)` 相容的 matching-block 方法，不能稱為標準序列比對的百分比 identity。

若 similarity 達門檻，或較短序列覆蓋率與長度比同時達門檻，即建立近似關係；每個連通分量保留一個代表。代表依網站 query coverage、probability、片段長度、平均 Cα pLDDT、accession 與輸入順序排序。[完整方法與公式](docs/methods.zh-TW.md)

此工具擷取 Foldseek 對齊區間，不會自動判定生物學結構域；也未執行研究專用的文獻補充、InterPro/Pfam 審核或裁切後重新比對。使用網站分數選代表，不代表重現任何研究的最終代表清單。

## ZIP 與保存期限

| 檔案 | 內容 |
| --- | --- |
| `pdb/*.pdb` | 保留的裁切模型 |
| `manifest.tsv` | 來源版本、分類、區間、原子數、序列核對、來源 URL 與來源／結果 SHA256 |
| `removed.tsv` | 去冗餘移除項目、代表與原因 |
| `skipped.tsv` | 未通過篩選、重複輸入及處理失敗紀錄 |
| `parameters.json` | 設定、版本、輸入 SHA256、統計與警告 |
| `README.txt` | 該工作的方法與限制 |

工作存取有效期為建立後 **24 小時**；逾期不能讀取或下載，但仍可用原憑證清除工作。這是存取期限，**不保證檔案已自動實體刪除**。目前使用者須按「清除工作」移除 R2 資料；關閉頁面不會刪除。

## 測試與建置

```sh
npm test
npm run typecheck
npm run build
```

一般 checkout 包含 16 個不依賴研究資料的核心與後端測試，涵蓋格式／門檻、裁切、64 組 Python matching-block 固定案例、分類分組、代表排序、工作憑證、重試、到期清除及 ZIP CRC。另有 3 個研究封存驗證預設略過；不應將略過項目計入本次通過數。若持有相容的封存資料，可按封存測試檔案內的 `FOLDCUT_RESEARCH_ROOT` 說明（指向包含 `publication_20261204` 的根目錄）啟用；儲存庫不附研究資料或座標全集。Python 僅用於測試 ZIP 相容性，網頁執行不需 Python。

## 部署到 Cloudflare

此專案使用 lockfile 中的 Cloudflare Vite plugin 1.x 與 Wrangler 流程。不要只升級 plugin 主版本而沿用舊部署指令；plugin 2.x 的建置／部署流程不同。[Vite plugin 部署說明](https://developers.cloudflare.com/workers/vite-plugin/get-started/)、[v2 遷移說明](https://developers.cloudflare.com/workers/vite-plugin/v2-beta/)

首次部署先登入並建立 R2 bucket：

```sh
npx wrangler login
npx wrangler r2 bucket create foldcut-jobs
npm run deploy
```

`wrangler.jsonc` 的 R2 綁定名稱為 `BUCKET`，bucket 名稱為 `foldcut-jobs`。若改名，須同步更改設定。bucket 已存在時可省略建立步驟；確認使用正確的 Cloudflare 帳號。`npm run deploy` 先建置再部署 Worker 與靜態資產；以終端回傳的網址為準。[官方 R2 建立與綁定說明](https://developers.cloudflare.com/r2/get-started/workers-api/)

部署後可檢查 `/api/health`：`storage: true` 表示 R2 綁定存在。再用示範輸入確認下載、裁切與 ZIP 流程。

獨立部署的網站不會繼承其他平台的私人權限。目前程式沒有網站會員登入，工作資料依隨機憑證存取；若僅供自己或實驗室使用，可在 Cloudflare 配置 Access。若公開服務，部署者需自行管理流量、用量與資料保存。不要將工作憑證、Cloudflare token 或本機資料提交至儲存庫。

## 授權與引用

本專案原創程式碼的授權尚待作者指定；公開可見不表示已授予一般再散布或修改授權。第三方元件與示範資料仍各自適用其原授權，見 [第三方告知](THIRD_PARTY_NOTICES.md)。使用產生的資料進行研究時，請引用實際使用的 Foldseek、AlphaFold 與 AlphaFold DB；方法文件附有來源連結。
