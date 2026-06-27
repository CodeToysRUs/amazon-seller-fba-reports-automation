# Amazon Seller FBA Reports Automation

Purple Bird / Ziniao WebDriver automation for requesting and downloading Amazon Seller Central FBA tax reports.

This project downloads the previous full calendar month's `Amazon VAT Transactions Report` from `Amazon Fulfilment Reports` for:

- `KKaccessory-UK-EU`
- `KK老店`

## Run

```powershell
Set-Location "C:\Users\MY-PC-Roman02\Documents\亚马逊发票、增值税交易报告（上月）\amazon-seller-fba-reports-automation"
npm run vat-transactions
```

## Safety Rules

- Uses only the Ziniao/Purple Bird browser session returned by the local Ziniao WebDriver bridge.
- Runs `KKaccessory-UK-EU` first, fully closes Ziniao, then opens `KK老店`.
- Verifies the two stores have different Ziniao session/device fingerprints.
- Switches marketplace through Amazon `Select an account`, prioritizing `United Kingdom`.
- Requests fresh `.csv` and `.txt` reports and downloads only the newest row created by that request.
- Does not download old ready reports already listed on the page.

## Output

The default target month is the previous full calendar month.

For example, when run in June 2026, files are saved under:

```text
C:\Users\MY-PC-Roman02\WPSDrive\1455403809\WPS企业云盘\明洋科技\团队文档\系统自动化文件集\数据\202605国外VAT
```

Output files:

- `KKA亚马逊增值税交易报告.csv`
- `KKA亚马逊增值税交易报告.txt`
- `KK亚马逊增值税交易报告.csv`
- `KK亚马逊增值税交易报告.txt`

Existing output files are moved to `backup\YYYYMMDD-HHMMSS\` before the newest downloads are saved.

## Optional Environment Variables

```powershell
$env:AMZ_VAT_TARGET_YEAR="2026"
$env:AMZ_VAT_TARGET_MONTH="5"
npm run vat-transactions
```

```powershell
$env:AMZ_VAT_ONLY_STORE="kka"
npm run vat-transactions
```

```powershell
$env:AMZ_VAT_DRY_RUN="1"
npm run vat-transactions
```

`AMZ_VAT_DRY_RUN=1` verifies navigation and controls without clicking request/download buttons.

## Validation

```powershell
npm run check
python ".\work\ziniao_webdriver_probe.py"
```
