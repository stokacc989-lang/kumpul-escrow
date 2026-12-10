#!/usr/bin/env python3
"""Build the KumpulEscrow pitch PDF (human judges, Cardano DevX Hackathon)."""
from reportlab.lib.pagesizes import A4
from reportlab.lib.units import mm
from reportlab.lib.colors import HexColor
from reportlab.platypus import (SimpleDocTemplate, Paragraph, Spacer, Table,
                                TableStyle, Image, PageBreak, HRFlowable)
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.enums import TA_LEFT
import os

OUT = os.path.join(os.path.dirname(__file__), "kumpul-escrow-pitch.pdf")
IMG = os.path.join(os.path.dirname(__file__), "..", "docs", "img", "dapp-home.png")

INK = HexColor("#1a2332")
ACCENT = HexColor("#2e7d32")
MUTED = HexColor("#5a6a7a")
LIGHT = HexColor("#eef3ee")

sTitle = ParagraphStyle("Title2", fontName="Helvetica-Bold", fontSize=30,
                        leading=34, textColor=INK)
sSub = ParagraphStyle("Sub", fontName="Helvetica", fontSize=13, leading=18,
                      textColor=MUTED)
sH = ParagraphStyle("H", fontName="Helvetica-Bold", fontSize=17, leading=21,
                    textColor=INK, spaceBefore=6, spaceAfter=6)
sB = ParagraphStyle("B", fontName="Helvetica", fontSize=11.5, leading=16.5,
                    textColor=INK, alignment=TA_LEFT, spaceAfter=6)
sMono = ParagraphStyle("Mono", fontName="Courier", fontSize=8.5, leading=11.5,
                       textColor=INK)
sCap = ParagraphStyle("Cap", fontName="Helvetica-Oblique", fontSize=9.5,
                      leading=12.5, textColor=MUTED, spaceBefore=4)

def footer(canvas, doc):
    canvas.saveState()
    canvas.setFont("Helvetica", 8.5)
    canvas.setFillColor(MUTED)
    canvas.drawString(20*mm, 12*mm, "KumpulEscrow — Cardano DevX Hackathon")
    canvas.drawRightString(A4[0]-20*mm, 12*mm, f"Page {doc.page}")
    canvas.restoreState()

def bullets(items):
    rows = [[Paragraph("•", sB), Paragraph(t, sB)] for t in items]
    t = Table(rows, colWidths=[8*mm, 162*mm])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"),
                           ("LEFTPADDING", (0, 0), (-1, -1), 2),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]))
    return t

story = []

# --- Page 1: cover ---
story += [Spacer(1, 38*mm),
          Paragraph("KumpulEscrow", sTitle),
          Spacer(1, 4*mm),
          Paragraph("Group money pots on Cardano — collect ADA toward a shared "
                    "goal, with the rules enforced by a smart contract instead "
                    "of trust in whoever holds the money.", sSub),
          Spacer(1, 10*mm),
          HRFlowable(width="100%", color=ACCENT, thickness=1.2),
          Spacer(1, 6*mm),
          Paragraph("<b>Team:</b> Treza Junianto (solo) — Sukoharjo, Indonesia<br/>"
                    "<b>Contact:</b> junikovlak@gmail.com · "
                    "github.com/stokacc989-lang<br/>"
                    "<b>Repository:</b> github.com/stokacc989-lang/kumpul-escrow<br/>"
                    "<b>Network:</b> Cardano preprod testnet (live deployment, "
                    "demo transactions below)", sB),
          Spacer(1, 8*mm),
          Paragraph("The name comes from the Indonesian word <i>kumpul</i> — "
                    "to gather, to collect together.", sB),
          PageBreak()]

# --- Page 2: problem + solution ---
story += [Paragraph("The problem", sH),
          Paragraph("Groups collect money together all the time: a community "
                    "fund, a team gift, a crowdfunded event, a shared "
                    "savings goal. Today that money usually sits in one "
                    "person's wallet or account. Everyone else has to trust "
                    "that person to hold it honestly, to pay it out when the "
                    "goal is reached, and to give it back when it is not. "
                    "That trust is exactly where group collections break "
                    "down — money goes missing, payouts stall, refunds "
                    "become arguments.", sB),
          Paragraph("The fix is well understood: put the pot under rules "
                    "nobody can bend. If the goal is reached by the "
                    "deadline, the beneficiary gets the pot. If it is "
                    "missed, every contributor gets their own money back. "
                    "No treasurer, no discretion, no argument.", sB),
          Paragraph("Our solution", sH),
          Paragraph("KumpulEscrow is that pot, implemented as a single "
                    "Aiken spend validator on Cardano. An organizer creates "
                    "a pot with a beneficiary, a goal amount, and a "
                    "deadline, and makes the first pledge. Anyone can "
                    "pledge while the pot is open. After the deadline the "
                    "contract itself decides the only two possible "
                    "outcomes:", sB),
          bullets([
              "<b>Goal reached</b> — the beneficiary claims the whole pot, "
              "with their signature. The pot closes.",
              "<b>Goal missed</b> — every pledger refunds exactly their own "
              "pledges. Nobody else can touch them, and the last refund "
              "closes the pot.",
          ]),
          Paragraph("Every spend of a pot re-checks the full accounting: "
                    "the lovelace in the pot must equal the sum of the "
                    "recorded pledges, the pot holds ADA only, there is "
                    "exactly one pot input, and the protocol's emergency "
                    "pause must be off. A malformed or manipulated pot "
                    "simply cannot move.", sB),
          PageBreak()]

# --- Page 3: how it works ---
story += [Paragraph("How it works", sH),
          Paragraph("Each pot is one UTxO at the script address. Its inline "
                    "datum records the beneficiary's key hash, the goal, "
                    "the deadline, and the full list of pledges made so "
                    "far. The three transitions are deliberately narrow:", sB),
          bullets([
              "<b>Pledge</b> — the pledger signs, the transaction is valid "
              "before the deadline, and the continuing pot output appends "
              "exactly one new pledge of at least 2 ADA.",
              "<b>Claim</b> — only after the deadline, only when the total "
              "reaches the goal, only with the beneficiary's signature.",
              "<b>Refund</b> — only after the deadline, only when the goal "
              "was missed, and only the pledger themselves can take their "
              "pledges back; everyone else's pledges stay untouched.",
          ]),
          Paragraph("The emergency pause uses the contracts-library "
                    "Settings protocol: every pot transaction reads a "
                    "Settings reference input and refuses to move while "
                    "<font face='Courier'>pause_protocol</font> is true. "
                    "That gives the protocol a credible stop button "
                    "without giving anyone discretion over individual "
                    "pots.", sB),
          Paragraph("People interact through a CIP-30 web dApp (connect a "
                    "wallet, create a pot, pledge, claim, refund) or a "
                    "command-line tool that drives the same flows. Both "
                    "read the chain through the public Koios preprod API "
                    "by default, so trying it needs no API key.", sB),
          Spacer(1, 3*mm),
          Image(IMG, width=150*mm, height=100.7*mm),
          Paragraph("The KumpulEscrow dApp: connect a preprod wallet, create "
                    "a pot, and watch pledges accumulate toward the goal.",
                    sCap),
          PageBreak()]

# --- Page 4: proof ---
proof_rows = [
    ["Item", "Value"],
    ["Escrow script hash",
     "5efcff1af02ed2e6cd6611e2dbf8b11ccd6cb4ec874e6467b6a58726"],
    ["Escrow script address",
     "addr_test1wp00elc67qhd9ekdvcg79klckywv6m95ajr5uer8k6jcwfsa56mqt"],
    ["Settings policy id",
     "bc3e70411c2cefb6b6109fad41249260eee547234f76c7534ef84af5"],
    ["Settings address",
     "addr_test1wz7ruuzprskwld4kzz066sfyjfswae28yd8hd36nfmuy4ag4ayz78"],
]
t = Table([[Paragraph(f"<b>{c}</b>" if i == 0 else c,
                       sB if j == 0 else sMono)
            for j, c in enumerate(row)] for i, row in enumerate(proof_rows)],
          colWidths=[42*mm, 128*mm])
t.setStyle(TableStyle([
    ("BACKGROUND", (0, 0), (-1, 0), LIGHT),
    ("GRID", (0, 0), (-1, -1), 0.4, MUTED),
    ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ("TOPPADDING", (0, 0), (-1, -1), 4),
    ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ("LEFTPADDING", (0, 0), (-1, -1), 5),
]))
story += [Paragraph("Live on preprod — and proven end to end", sH),
          Paragraph("The validator and a Settings instance are deployed on "
                    "the Cardano preprod testnet:", sB),
          t, Spacer(1, 4*mm),
          Paragraph("Two complete pot lifecycles were run on preprod as a "
                    "public demo. <b>Claim path</b> (goal 5 ADA, reached): "
                    "pot created in tx <font face='Courier'>674aca64…3952"
                    "</font>, a 3 ADA pledge brought the pot to its goal "
                    "in <font face='Courier'>4765dc49…4ae3</font>, and "
                    "the beneficiary claimed after the deadline in "
                    "<font face='Courier'>f64e9bd5…4dc1</font>. "
                    "<b>Refund path</b> (goal 10 ADA, missed at 4 ADA): "
                    "pot created in <font face='Courier'>30d51577…0cc7"
                    "</font>, a 2 ADA pledge in <font face='Courier'>"
                    "cc108b82…1456</font>, and the pledger refunded after "
                    "the deadline in <font face='Courier'>143a54ac…981b"
                    "</font>. Full transaction links are in the "
                    "repository README. The script address now holds no "
                    "UTxOs — both demo pots closed exactly as the rules "
                    "require.", sB),
          Paragraph("Testing", sH),
          bullets([
              "<b>21 on-chain checks</b> (Aiken): pledge, claim, and refund "
              "happy paths, plus the failure cases — paused protocol, "
              "malformed pot accounting, claim before the deadline, "
              "refunding someone else's pledge, and steal attempts.",
              "<b>13 off-chain unit tests</b> (MeshJS): datum encoding and "
              "transaction builders.",
              "<b>Devnet end-to-end tests</b> (Yaci DevKit): both full "
              "lifecycles — claim and refund — run against a local "
              "devnet, including the rejections (pledge while paused, "
              "claim on a missed goal).",
          ]),
          Paragraph("One command runs everything: "
                    "<font face='Courier'>just test</font>.", sB),
          PageBreak()]

# --- Page 5: architecture + roadmap ---
story += [Paragraph("Architecture", sH),
          Paragraph("The project is built with cardano-init (Aiken + MeshJS "
                    "+ Yaci DevKit) and composes through its two seams: "
                    "the CIP-57 blueprint carries the compiled validators "
                    "from the on-chain build to the off-chain library and "
                    "frontend, and the environment file carries the chain "
                    "connection — a local devnet when one is running, "
                    "otherwise Blockfrost, otherwise the public Koios "
                    "API.", sB),
          bullets([
              "<b>on-chain/</b> — the Aiken escrow validator and its tests; "
              "produces the blueprint.",
              "<b>off-chain/</b> — MeshJS transaction builders, the "
              "Settings driver, and a CLI for every pot flow.",
              "<b>frontend/</b> — the CIP-30 dApp, bundled with esbuild "
              "and served statically.",
              "<b>devnet/</b> — Yaci DevKit local devnet and the "
              "integration tests.",
              "<b>spec/</b> — the protocol specification the code is "
              "reviewed against.",
          ]),
          Paragraph("The contracts-library Settings protocol is used "
                    "on-chain through <font face='Courier'>contracts-"
                    "library-aiken</font> and off-chain through "
                    "<font face='Courier'>@contracts-library/meshjs</font>, "
                    "with versions pinned together.", sB),
          Paragraph("Roadmap", sH),
          bullets([
              "<b>Mainnet readiness</b> — an independent review of the "
              "validator, then a mainnet deployment with the same "
              "Settings-gated pause.",
              "<b>Richer pots</b> — native-token pledges alongside ADA, "
              "and milestone pots that release in stages as goals are "
              "met.",
              "<b>Discovery</b> — a public pot directory so communities "
              "can find and join open pots without sharing links by "
              "hand.",
              "<b>Mobile</b> — wallet-connect flows tuned for phone "
              "wallets, where most community members actually are.",
          ]),
          Paragraph("KumpulEscrow is small on purpose: one validator, "
                    "three transitions, accounting checked on every move. "
                    "Group money deserves exactly that — rules nobody has "
                    "to trust anyone to follow.", sB),
          Spacer(1, 4*mm),
          HRFlowable(width="100%", color=ACCENT, thickness=1.2),
          Spacer(1, 3*mm),
          Paragraph("Repository: github.com/stokacc989-lang/kumpul-escrow · "
                    "Treza Junianto (solo) · junikovlak@gmail.com", sB)]

doc = SimpleDocTemplate(OUT, pagesize=A4, leftMargin=20*mm, rightMargin=20*mm,
                        topMargin=18*mm, bottomMargin=18*mm,
                        title="KumpulEscrow — pitch",
                        author="Treza Junianto")
doc.build(story, onFirstPage=footer, onLaterPages=footer)
print("wrote", OUT)
