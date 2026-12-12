# FoldCut AFDB 處理方法

本文件描述公開網頁工具的演算法與預設值，供軟體方法說明與研究紀錄使用。實際分析須以各工作 ZIP 中的 `parameters.json`、來源模型版本、輸入 SHA256 與輸出 manifest 為準。公開示範輸入使用公共 AFDB 目標及人工設定欄位，不提供真實研究搜尋得分，亦不能作為研究結果引用。

## 輸入與篩選

使用者先在 Foldseek 完成結構搜尋，再上傳包含 AFDB 目標的 tab 分隔結果。程式支援網站完整 21 欄無表頭輸出，以及具表頭 TSV。必要資訊包括 query、含 fragment 與版本的 AFDB target、Probability、查詢與目標的起迄位置及全長，以及完整無 gap 的目標胺基酸序列 `tseq`；分類資訊可由 `taxid` 與物種名稱提供。一般 12 欄結果未包含所需完整資料，不直接接受。[Foldseek 方法](https://doi.org/10.1038/s41587-023-01773-0)

對每筆合法 AFDB 結果計算查詢端覆蓋率：

```text
query coverage = (|qend − qstart| + 1) / qlen
candidate crop length = tend − tstart + 1
```

預設保留 Probability ≥ 0.95、query coverage ≥ 0.70，且候選裁切長度 ≥ 80 個殘基的結果。上述門檻均可由使用者調整。相同 query、相同 AFDB 模型版本與相同裁切區間的重複輸入先合併，留下對應紀錄；此步驟不受後續去冗餘模式影響。

每份上傳檔案最多 25 MiB、5,000 筆資料列；篩選與重複輸入合併後，每個工作最多處理 1,000 個模型。超出目前設定的模型數上限時停止並提示調整設定，不自動截斷清單。無效或非 AFDB 資料列附行號與原因略過；整份檔案缺少必要欄位時直接拒絕。

## 指定版本下載與序列核對

程式由 accession、fragment 與模型版本組成 AFDB 官方 PDB URL，只連線至 `https://alphafold.ebi.ac.uk/files/`。例如目標 `AF-P12345-F1-model_v6` 對應同名 `.pdb`，不接受使用者自訂下載網址。來源 PDB 上限為 8 MiB。若指定版本不存在，記錄該筆失敗，不以其他版本或 fragment 替代。[AlphaFold DB](https://alphafold.ebi.ac.uk/)

下載後依來源結構的 Cα 記錄建立完整胺基酸序列，要求其長度等於 `tlen` 且逐字符合輸入 `tseq`，以檢查目標與實際座標來源的一致性。多模型、多鏈、替代構形、重複原子、缺少 Cα 或完整序列不一致等情況會拒絕該筆裁切，並保留可檢視的失敗原因。

本流程不以 query 序列推測邊界，也不因模型資料庫更新而靜默改換來源；輸入匯出檔與官方來源不一致時，須由使用者處理該差異。

## 結構裁切

裁切邊界採 Foldseek 目標 `tstart–tend` 的 **1 起始、包含兩端點的 Cα 順序索引**。先按來源 PDB 中殘基的 Cα 出現順序定位所選範圍，再保留這些殘基的全部原始 `ATOM` 記錄，維持原座標、原子編號、殘基編號與 insertion code；不將索引數值直接當作 PDB 殘基編號。輸出另附來源與裁切說明標頭。

因此，候選裁切長度為 `tend − tstart + 1`，不是 query 對齊長度，也不是只保留 Cα 原子。成功片段會記錄 Cα 數、ATOM 數與 Cα B-factor 所載 pLDDT 的平均值。pLDDT 預設只用於代表排序，未另設信心分數篩選門檻。

此連續區間表示搜尋結果的目標對齊範圍，不構成生物學結構域辨識或完整功能域驗證。工具不包含文獻補充、InterPro/Pfam 審核、實驗參考邊界判讀及裁切後 Foldseek 重新比對。

## 同查詢、同分類的序列去冗餘

僅對已成功下載、核對及裁切的片段比較。首先依 query 分組，再依分類鍵分組：優先使用有效正整數 taxid，缺少時使用有效物種名稱。taxid 群組與名稱群組不自行推定等價；缺少兩者或標示 unknown 等未知值時，每筆獨立保留。不同 query 或分類群組之間不去冗餘。

提供三種模式：`none` 保留所有成功片段；`exact` 合併同組中完全相同的裁切序列；預設 `near` 建立近似序列關係圖，對每個連通分量選一個代表。

`near` 對非空裁切序列採與 Python `difflib.SequenceMatcher(None, a, b, autojunk=False)` 相容的 matching-block 計算，停用常見字符自動排除。設兩序列長度為 LA、LB，matching blocks 的總匹配長度為 M：

```text
similarity = 2M / (LA + LB)
shorter-sequence coverage = M / min(LA, LB)
length ratio = min(LA, LB) / max(LA, LB)

建立近似關係，當且僅當：
similarity ≥ similarity threshold
OR
(shorter-sequence coverage ≥ coverage threshold
 AND length ratio ≥ length-ratio threshold)
```

三個預設門檻依序為 **0.90、0.95、0.70**，均可調整。這是 matching-block 相似度，不能替換稱為標準局部／全域序列比對的 identity 百分比。計算保留輸入順序與最長匹配同分時的選擇規則；部分序列交換比較順序可改變結果。[Python SequenceMatcher 說明](https://docs.python.org/3/library/difflib.html#difflib.SequenceMatcher)

連通分量具有傳遞性：A 與 B、B 與 C 符合門檻時，三者可屬同一組，即使 A 與 C 未直接符合成對門檻。因此移除項目不保證直接與最終代表達到門檻。

各組代表依序優先選取網站 query coverage 較高、Probability 較高、裁切 Cα 數較多、平均 Cα pLDDT 較高、accession 字典序較前，以及輸入順序較前者。這是通用網站分數政策，與使用裁切後重新比對分數或研究者人工審核的代表政策不同。

## 工作執行與可追溯輸出

網頁最多同時發出三筆下載與裁切請求，序列近似比較在瀏覽器 Web Worker 執行；處理期間須保持頁面開啟。成功結果可重用，失敗項目可重試後重新完成去冗餘。工作狀態及裁切結果保存在 R2；分頁以 `sessionStorage` 保存工作 ID 與隨機憑證，重新整理後可嘗試接續，不提供關閉分頁後的背景批次執行保證。

ZIP 包含保留的 PDB、`manifest.tsv`、`removed.tsv`、`skipped.tsv`、`parameters.json` 與 `README.txt`。紀錄包含來源版本與 URL、分類、裁切索引、序列核對、原子統計、代表對應、排除或失敗原因、輸入及來源／結果 SHA256、程式版本、參數與時間。保留 PDB 的未壓縮總量最多 1 GiB；伺服器逐檔封裝並串流產生 ZIP，環境支援時使用 DEFLATE，否則使用標準 STORE。

工作建立後 24 小時失去讀取與下載權限；到期不是伺服器自動實體刪除保證。使用者可用「清除工作」及原工作憑證刪除其 R2 資料，到期後仍可清除。下載 ZIP 不會自動清除工作。

## 驗證範圍

公開 checkout 的一般測試涵蓋 10 個核心測試與 6 個後端測試，包括 64 組固定的 Python matching-block 對照案例、Cα 順序裁切、原始 ATOM 保留、錯誤來源拒絕、分組與傳遞關係、憑證隔離、重試、到期清除及 ZIP CRC。3 個依賴研究封存資料的驗證僅於明確提供 `FOLDCUT_RESEARCH_ROOT`，且該根目錄下包含相容 `publication_20261204` 封存資料時執行；預設略過不代表已在使用者環境重現。

這些測試確認已覆蓋條件下的程式行為，不代表任意 Foldseek 匯出格式或所有生物學情境均適用。獨立使用者應保留自己的完整輸入、輸出紀錄及最終生物學判讀。

## 相關方法引用

1. van Kempen, M. et al. (2024). *Fast and accurate protein structure search with Foldseek.* Nature Biotechnology 42, 243–246. [DOI: 10.1038/s41587-023-01773-0](https://doi.org/10.1038/s41587-023-01773-0)
2. Jumper, J. et al. (2021). *Highly accurate protein structure prediction with AlphaFold.* Nature 596, 583–589. [DOI: 10.1038/s41586-021-03819-2](https://doi.org/10.1038/s41586-021-03819-2)
3. Varadi, M. et al. (2024). *AlphaFold Protein Structure Database in 2024: providing structure coverage for over 214 million protein sequences.* Nucleic Acids Research 52(D1), D368–D375. [DOI: 10.1093/nar/gkad1011](https://doi.org/10.1093/nar/gkad1011)
4. Python Software Foundation. *difflib — Helpers for computing deltas; SequenceMatcher.* [官方文件](https://docs.python.org/3/library/difflib.html#difflib.SequenceMatcher)
