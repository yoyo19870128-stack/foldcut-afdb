# 第三方元件與資料告知

本文件說明第三方來源；它不替本專案原創程式碼指定授權。本專案原創部分的授權待作者指定，第三方權利與授權仍各自適用。

## Python difflib 與 matching-block 移植

`lib/afdb-core.mjs`（及供瀏覽器使用的相同副本）的 `sequenceMetrics` 將 Python 標準函式庫 `difflib.SequenceMatcher` 的 matching-block 行為移植至 JavaScript。此移植只處理序列統計，固定使用無 junk、`autojunk=False` 的行為；以 Map 儲存索引、保留最長匹配的同分規則，省略通用 diff／opcode API 與不影響匹配總長度的相鄰區塊合併，並另輸出較短序列覆蓋率與長度比。空序列的統計值由本工具明確定義為 0。這是對上游所作變更的摘要。

來源：[CPython difflib.py](https://github.com/python/cpython/blob/v3.13.11/Lib/difflib.py)、[CPython 完整 LICENSE](https://github.com/python/cpython/blob/v3.13.11/LICENSE)、[Python 授權文件](https://docs.python.org/3.13/license.html)。下列保留 CPython v3.13.11 LICENSE 的 PSF Version 2 章節與其著作權告知；參考版本用於固定告知來源，不表示所有測試均在此 Python 版本執行。

```text
PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2
--------------------------------------------
1. This LICENSE AGREEMENT is between the Python Software Foundation
("PSF"), and the Individual or Organization ("Licensee") accessing and
otherwise using this software ("Python") in source or binary form and
its associated documentation.
2. Subject to the terms and conditions of this License Agreement, PSF hereby
grants Licensee a nonexclusive, royalty-free, world-wide license to reproduce,
analyze, test, perform and/or display publicly, prepare derivative works,
distribute, and otherwise use Python alone or in any derivative version,
provided, however, that PSF's License Agreement and PSF's notice of copyright,
i.e., "Copyright (c) 2001-2024 Python Software Foundation; All Rights Reserved"
are retained in Python alone or in any derivative version prepared by Licensee.
3. In the event Licensee prepares a derivative work that is based on
or incorporates Python or any part thereof, and wants to make
the derivative work available to others as provided herein, then
Licensee hereby agrees to include in any such work a brief summary of
the changes made to Python.
4. PSF is making Python available to Licensee on an "AS IS"
basis.  PSF MAKES NO REPRESENTATIONS OR WARRANTIES, EXPRESS OR
IMPLIED.  BY WAY OF EXAMPLE, BUT NOT LIMITATION, PSF MAKES NO AND
DISCLAIMS ANY REPRESENTATION OR WARRANTY OF MERCHANTABILITY OR FITNESS
FOR ANY PARTICULAR PURPOSE OR THAT THE USE OF PYTHON WILL NOT
INFRINGE ANY THIRD PARTY RIGHTS.
5. PSF SHALL NOT BE LIABLE TO LICENSEE OR ANY OTHER USERS OF PYTHON
FOR ANY INCIDENTAL, SPECIAL, OR CONSEQUENTIAL DAMAGES OR LOSS AS
A RESULT OF MODIFYING, DISTRIBUTING, OR OTHERWISE USING PYTHON,
OR ANY DERIVATIVE THEREOF, EVEN IF ADVISED OF THE POSSIBILITY THEREOF.

6. This License Agreement will automatically terminate upon a material
breach of its terms and conditions.
7. Nothing in this License Agreement shall be deemed to create any
relationship of agency, partnership, or joint venture between PSF and
Licensee.  This License Agreement does not grant permission to use PSF
trademarks or trade name in a trademark sense to endorse or promote
products or services of Licensee, or any third party.

8. By copying, installing or otherwise using Python, Licensee
agrees to be bound by the terms and conditions of this License
Agreement.
```

## AFDB 示範資料

示範輸入的目標序列、模型識別與分類資訊取自公開 AlphaFold Protein Structure Database（EMBL-EBI 與 Google DeepMind）。示範中的 `demo_query`、Probability 與查詢對齊欄位為人工設定，只用於操作與格式展示，不是真實研究搜尋結果。未附原研究查詢序列或原研究座標資料。

| 公開模型 | 示範目標區間（Cα 順序索引） | 官方來源 |
| --- | --- | --- |
| `AF-A0A401PQI6-F1-model_v6` | 18–363 | [PDB v6](https://alphafold.ebi.ac.uk/files/AF-A0A401PQI6-F1-model_v6.pdb) |
| `AF-A0A7J7RUZ3-F1-model_v6` | 76–421 | [PDB v6](https://alphafold.ebi.ac.uk/files/AF-A0A7J7RUZ3-F1-model_v6.pdb) |
| `AF-A0A2Z6MNT8-F1-model_v6` | 103–449 | [PDB v6](https://alphafold.ebi.ac.uk/files/AF-A0A2Z6MNT8-F1-model_v6.pdb) |

AFDB 官方目前將一般 AFDB 資料以 [Creative Commons Attribution 4.0 International（CC BY 4.0）](https://creativecommons.org/licenses/by/4.0/) 提供；AlphaFold Kinome 資料有另行標示的 CC BY-NC 4.0 例外。本範例為上述一般 AFDB AF2 單體模型。此資料授權不替本專案程式碼指定授權。[AFDB 官方下載與授權說明](https://www.alphafold.ebi.ac.uk/download)

資料引用：Varadi, M. et al. (2024), *AlphaFold Protein Structure Database in 2024: providing structure coverage for over 214 million protein sequences*, [DOI: 10.1093/nar/gkad1011](https://doi.org/10.1093/nar/gkad1011)；Jumper, J. et al. (2021), *Highly accurate protein structure prediction with AlphaFold*, [DOI: 10.1038/s41586-021-03819-2](https://doi.org/10.1038/s41586-021-03819-2)。使用者自行下載的其他資料，仍須依各來源當時的授權與引用要求處理。

## npm 相依套件

React、React DOM、Vite、TypeScript、Wrangler、Cloudflare Vite plugin 與其他相依套件由 npm 安裝；各自的授權告知隨套件分發，以 lockfile 對應版本中的 `LICENSE`／`NOTICE` 為準。此專案不以原創程式碼的授權取代套件授權，也未隨原始碼另行夾帶舊 Sites 或 shadcn vendor 檔案。

Foldseek 是輸入結果的來源工具，本專案不包含或重新分發 Foldseek 執行檔。[Foldseek 原始碼與授權](https://github.com/steineggerlab/foldseek)
