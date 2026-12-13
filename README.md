# 台灣 J-POP 演唱會活動表

靜態網頁位於 `dist/`。在專案根目錄啟動本機預覽。

```sh
python3 -m http.server 8765 --bind 127.0.0.1 --directory dist
```

開啟 [http://127.0.0.1:8765/](http://127.0.0.1:8765/)。

## 活動資料

`dist/events.json` 收錄 KKTIX、Ticket Plus 遠大售票、寬宏售票、年代售票、ibon 售票及 tixCraft 拓元售票的台灣演出。每場演出各占一筆。`updatedAt` 記錄最近一次有實質異動的查核時間，`url` 連到各場的售票頁。

| 欄位 | 用途 |
| --- | --- |
| `id` | 每場演出的唯一識別碼 |
| `artist`、`title`、`organizer`、`venue` | 藝人、活動標題、主辦單位及場地 |
| `salesStartAt`、`salesEndAt` | 售票或抽選登記的起訖時間 |
| `startsAt`、`endsAt` | 演出起訖時間。只公布日期時可加上 `startsOn` |
| `url`、`platform` | 售票頁及平台識別碼。平台可用 `kktix`、`ticketplus`、`kham`、`era`、`ibon`、`tixcraft` |
| `salesKind`、`salesClosed`、`soldOut`、`salesNote`、`performanceNote` | 選填。記錄售票方式、已截止、完售，以及其他售票或演出資訊 |

已查得的時間使用 ISO 8601 (標準日期時間格式) 與台灣時區，例如 `2026-12-20T12:00:00+08:00`。未公布的時間使用 `null`。

瀏覽器每 15 秒用訪客裝置時間更新售票狀態及倒數。網頁一律以台灣時間顯示日期。演出結束超過 30 天後，網頁會從所有清單、搜尋結果及場次統計中排除該場。此過濾機制獨立運作，無須等待每日任務或售票平台下架。

30 天從 `endsAt` 起算。若未公布結束時間，網頁會在演出日期隔天的台灣時間零時將該場移至「已結束演出」，並從此時起算。若演出日期也未知，該場會繼續顯示及追蹤。

每日任務依 [TASKS.md](TASKS.md) 執行。每輪先將完整的 `dist/events.json` 備份到執行主機的 `Logs/archives/`。確認備份與原檔逐位元組一致且通過資料驗證後，才從候選檔移除過期場次。發布前會再次核對正式檔、備份與移除清單。備份只保留在本機。

## GitHub Pages 部署

將儲存庫的 Pages 發布來源設為 GitHub Actions。`main` 收到 `dist/`、驗證程式或部署流程的變更時，工作流程先驗證 `events.json`，再發布 `dist/`。驗證失敗時，線上網站繼續提供上一版。

每日資料整理在外部執行。比對 `events` 內容，發現場次或票務異動後再更新 `updatedAt` 並推送。只有到期移除也算異動。推送前可在本機驗證。

```sh
node scripts/validate-events.mjs
```

## 首頁圖像

`dist/assets/concert.jpg` 是內建 ImageGen (圖像生成) 製作的舞台示意圖。使用的提示如下。

> Use case: photorealistic-natural. Generate an ultrawide landscape editorial photo for a Taiwanese J-POP concert calendar hero. From the rear of a packed indoor live house, visible natural anonymous crowd silhouettes with a few hands in the air along lower edge. Stage has thin amber gold and peach light beams cutting through subtle charcoaled haze, a distant small performing group at center-right with no recognisable individuals, and a dark venue ceiling. Main light composition just right of center, very dark negative space in the left half for large HTML heading. Deep near-black charcoal monochrome with warm golden amber highlights only. Cinematic 35mm film grain, crisp lighting, realistic concert photography. Wide image with room to crop top and bottom. No text, signage, letters, watermark, logos.
