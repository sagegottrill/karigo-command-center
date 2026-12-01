# Figma spec — 4. TM Engineering & Maintenance (from FleetOpsX (6) folder)

All inline with the existing design language (Petroline Transport Ltd). Palette:
ink `#1B2432`, body `#344256`, muted `#5C6470`, faint `#8E95A1`, hairline `#E2E5E9`,
page bg `#F1F2F4`, red `#ED351D`, red-tint `#FEF2F1`, green `#2ECC71`,
table header `#F1F3F5`, disabled `#C4CAD2`.

## A. Parts Requests Authorization board (Parts Request.png)
- Page header: título "Parts Requests Authorization" (24px) + uppercase 2-line
  caption: "REVIEW AND AUTHORIZE PARTS AND LUBRICANT REQUEST FROM INVENTORY
  DEFECT REPORT LOGGED BY ENGINEERING DURING PHYSICAL INSPECTION."
- Right buttons: "Request Lubricant" (ink), "Request Part" (red),
  "Fleet Maintenance Report" (white, hairline border, muted text).
- One white card: "Part Request Awaiting Approval" (20px) + red count badge.
  Right: tab chip group on `#F1F2F4` (p-1, rounded 8px): "Parts Requests (n)"
  active = white chip w/ shadow; "Lubricant Requests (n)" inactive. Hairline below.
- Request cards (rounded 8px + hairline): title `P092 (GGE541XA)` / `TL124 (TL541XA)` /
  `Workshop` (15px semibold); under it "Requested by:" + "Engr. David Doe".
  Right: [stage Awaiting HOE Review] → single DISABLED gray "Authorize Approval"
  + printer icon button. [stage Awaiting Admin Approval] → "Reject Request" (white,
  hairline, muted text) + enabled green "Authorize Part Approval" + printer icon.
- Description panel: red-tint bg rounded 6px; "Description:" red semibold then the text.
- Details table: header row `#F1F3F5` — "Part Number | Quantity | Available Stock".
  Rows: part name; quantity in a small bordered chip (~28px); stock right-aligned.
  Lubricant tab: headers "Lubricant | Quantity | Available Stock"; value
  "Diesel", quantity chip "60litres" / "40 kg" (unit inside the chip), stock "4500litres".
- Footer: "1 - 3 of 3" left; right: prev/next arrows + "Export CSV" ink button
  with upload icon (Figma literally says "Export CVS" — typo).

## B. Request Parts modal (Parts Request-Form*; head/tail/workshop/+parts/+add/+quantity)
- ~520px modal; ink header bar inset (rounded ~8px, margins): "Request Parts"
  white 17px semibold + "Requested by: Senior Engineer" (12px white/60).
- "Target Equipment Allocation *" (15px; red *). Three radio CHIPS inline
  (Truck Head / Truck Tail / Workshop): rounded-full pill, hairline border,
  ~36px, red filled radio dot when active.
  - head/tail selected → truck SELECT appears inline right of the chips
    (dark 1.5px border, rounded, "Select" placeholder when nothing chosen);
    workshop → no truck select.
- "Reason for Request: *" — textarea (2 rows, hairline border, rounded 8px,
  placeholder "e.g.enter description").
- "Requested by: *" — input (placeholder "e.g. Engr. Joe").
- Section "Add Parts from Inventory" (15px semibold, hairline above).
- Two columns: "Select Spare Parts *" select (placeholder "Select"); "Quantity *"
  stepper (– 1 +, ink border, rounded, no suffix).
- "Add Part" full-width ink button.
- Added lines table (light bg): "Part No. | Quantity | trash"; rows part name /
  qty / red trash; footer "Total Parts Requested | n" (n = line count).
- Footer row after hairline: "Cancel" plain-text button left, "Submit Requests"
  red button right.

## C. Request Lubricant modal (lubrication Request-Form* + head/tail/workshop)
- Same modal chrome, title "Request Lubricant".
- "Target Equipment Allocation *" radio chips (+ truck select when head/tail).
- "Select Lubricant *" — three radio chips: Diesel / Gas / Motor Oil.
- Motor Oil active → "Select Oil Type" dropdown inline right of the chips
  (shelf oil SKUs). NOTE: the Figma shows NO quantity field anywhere, but the
  board cards display quantity chips ("60litres", "10litres") and the backend
  requires quantity — pragmatic call: keep a Quantity stepper for Diesel/Gas/
  Motor Oil draws (flag to user as the one deliberate deviation).
- "Reason for Request *" textarea; "Requested by: *" input; Cancel / Submit Requests.

## D. Standardized Fleet Maintenance Report (Report+head / +tail)
- Back arrow (page top-left), title + uppercase caption as in code today.
- Left card: ink segmented control two segments "Truck Head (n)" / "Truck Tail (n)"
  (active = white bg ink text). Below: "Truck Heads under Maintenance" + red badge.
  Asset cards: title `P092 • GGE5211XY` + right red-outline chip "In Repair";
  body = defect line (e.g. "Brake pad calibration needs refinement");
  "Reported on: <date>" gray; "Resolve Target: <date>" red. Selected = red-tint
  bg + red border.
- Right card: header "Fleet Maintenance Report" + red-outline chip "MNT-REP-…".
  Ink details block (rounded 12px, hairline under heading): head → Head Number /
  Plate No / Make/Model; tail → Tail Number / Tail Type / Cargo Size
  (labels #8FA0B3, values white).
- "Issue Diagnostics and Description" block on #F1F3F5: single-line value box
  (primary defect) + tall box (diagnostic details/notes).
- Row: "Reported on (Automated)" date input (calendar icon) + "Expected Date to
  Resolve *" date input red-bordered on red-tint, calendar icon.
- Hairline; "Print Report" white button with printer icon, right-aligned.
