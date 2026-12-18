"""Text lines from a CV file, keeping the reading order of the layout (docs/features/cv-import.md).

PDF: pdfminer.six gives every character with its position. Characters that follow each other become runs; runs on the
same baseline become one line; a wide gap inside a line becomes three spaces. Two-column layouts are read column by
column, with any full-width header first, so a sidebar's skills do not interleave with the main column's experience.

DOCX: Mammoth's document tree (not HTML) gives paragraphs, list items, headings and table rows as lines.
"""
import io
import math
import re
import unicodedata
from itertools import islice

MAX_PAGES = 6
MAX_LINES = 2_000


def layout_page(runs: list[dict], page_width: float) -> list[dict]:
    """Reading-order lines for one page."""
    items = [run for run in runs if run["text"].strip() and math.isfinite(run["x"]) and math.isfinite(run["y"])]
    if not items:
        return []
    split = _column_split(items, page_width)
    if not split:
        return _group(items)
    return [line for part in split for line in _group(part)]


def _column_split(items: list[dict], page_width: float) -> tuple[list[dict], list[dict], list[dict]] | None:
    """A vertical gutter between 25% and 75% of the width that no body text crosses; text crossing it may only sit above."""
    best = None
    best_balance = 0
    gutter = page_width * 0.25
    while gutter <= page_width * 0.75:
        s = gutter
        gutter += 2
        left = [item for item in items if item["x"] + item["width"] <= s - 6]
        right = [item for item in items if item["x"] >= s + 6]
        if len(left) < 5 or len(right) < 5:
            continue
        others = [item for item in items if item["x"] + item["width"] > s - 6 and item["x"] < s + 6]
        top = min(max(item["y"] for item in left), max(item["y"] for item in right))
        # Anything crossing the gutter must be above both columns (a full-width name and contact header), and the
        # columns must really run side by side (both have text in the same vertical band).
        if any(item["y"] <= top + 1 for item in others):
            continue
        bottom = max(min(item["y"] for item in left), min(item["y"] for item in right))

        def beside(side: list[dict]) -> int:
            return len({round(item["y"]) for item in side if bottom - 1 <= item["y"] <= top + 1})

        if beside(left) < 3 or beside(right) < 3:
            continue
        balance = min(len(left), len(right))
        if balance > best_balance:
            best_balance = balance
            header = others + [item for item in left + right if item["y"] > top + 1]
            best = (header, [item for item in left if item["y"] <= top + 1], [item for item in right if item["y"] <= top + 1])
    return best


def _group(items: list[dict]) -> list[dict]:
    """Runs on the same baseline become one line, left to right, with spacing from the gaps."""
    rows: list[list[dict]] = []
    for item in sorted(items, key=lambda run: (-run["y"], run["x"])):
        tolerance = max(2, (rows[-1][0] if rows else item)["size"] * 0.45)
        if rows and abs(rows[-1][0]["y"] - item["y"]) <= tolerance:
            rows[-1].append(item)
        else:
            rows.append([item])
    lines = []
    for row in rows:
        row.sort(key=lambda run: run["x"])
        size = max(run["size"] for run in row)
        text = ""
        end = -math.inf
        for run in row:
            gap = run["x"] - end
            if text and gap > size * 1.8:
                text += "   "
            elif text and gap > size * 0.12 and not text.endswith(" ") and not run["text"].startswith(" "):
                text += " "
            text += run["text"]
            end = run["x"] + run["width"]
        if text.strip():
            lines.append({"text": text.rstrip(" \t"), "size": round(size, 1)})
    return lines


def _characters(node):
    from pdfminer.layout import LTChar, LTContainer

    for child in node:
        if isinstance(child, LTChar):
            yield child
        elif isinstance(child, LTContainer):  # text inside an embedded drawing
            yield from _characters(child)


def _runs(page) -> list[dict]:
    """Characters that follow each other on one baseline, joined."""
    runs: list[dict] = []
    for char in _characters(page):
        text = char.get_text()
        if re.fullmatch(r"\(cid:\d+\)", text):  # a glyph the font gives no letter for
            continue
        if "\ufb00" <= text[:1] <= "\ufb06":  # ligatures such as "fi" drawn as one glyph
            text = unicodedata.normalize("NFKC", text)
        y = char.matrix[5]
        last = runs[-1] if runs else None
        gap = char.x0 - (last["x"] + last["width"]) if last else 0
        if last and abs(last["y"] - y) < 0.1 and abs(last["size"] - char.size) < 0.1 and -char.size * 0.5 < gap <= char.size * 0.12:
            last["text"] += text
            last["width"] = char.x1 - last["x"]
        else:
            runs.append({"text": text, "x": char.x0, "y": y, "width": char.x1 - char.x0, "size": char.size})
    return runs


def pdf_lines(data: bytes) -> list[dict]:
    from pdfminer.converter import PDFPageAggregator
    from pdfminer.pdfdocument import PDFDocument
    from pdfminer.pdfinterp import PDFPageInterpreter, PDFResourceManager
    from pdfminer.pdfpage import PDFPage
    from pdfminer.pdfparser import PDFParser

    resources = PDFResourceManager()
    device = PDFPageAggregator(resources, laparams=None)
    interpreter = PDFPageInterpreter(resources, device)
    lines: list[dict] = []
    for page in islice(PDFPage.create_pages(PDFDocument(PDFParser(io.BytesIO(data)))), MAX_PAGES):
        interpreter.process_page(page)
        layout = device.get_result()
        lines += layout_page(_runs(layout), layout.width)
        if len(lines) >= MAX_LINES:
            break
    return lines[:MAX_LINES]


def docx_lines(data: bytes) -> list[dict]:
    """List items get a bullet, headings a larger size, "All caps" is applied, and table rows become one line."""
    from mammoth import docx

    lines: list[dict] = []

    def text_of(node, caps: bool = False) -> tuple[str, float]:
        kind = type(node).__name__
        if kind == "Text":
            return (node.value.upper() if caps else node.value), 0
        if kind == "Tab":
            return "   ", 0
        if kind == "Break":
            return "\n", 0
        text, size = "", getattr(node, "font_size", None) or 0
        for child in getattr(node, "children", None) or []:
            part, part_size = text_of(child, caps or bool(getattr(node, "is_all_caps", False)))
            text += part
            size = max(size, part_size)
        return text, size

    def push(text: str, size: float) -> None:
        for piece in text.split("\n"):
            clean = piece.replace("\u00a0", " ").strip()
            if clean and len(lines) < MAX_LINES:
                lines.append({"text": clean, "size": size})

    def walk(node) -> None:
        if len(lines) >= MAX_LINES:
            return
        kind = type(node).__name__
        if kind == "Paragraph":
            text, size = text_of(node)
            heading = re.fullmatch(r"heading\s*(\d)|title", node.style_name or "", re.I)
            heading_size = 0 if not heading else max(12, 22 - int(heading[1]) * 2) if heading[1] else 22
            push(f"• {text.strip()}" if node.numbering else text, max(size or 11, heading_size))
        elif kind == "TableRow":
            cells = [" ".join(filter(None, (text_of(child)[0].strip() for child in cell.children))) for cell in node.children]
            push("   ".join(filter(None, cells)), 11)
        else:
            for child in getattr(node, "children", None) or []:
                walk(child)

    walk(docx.read(io.BytesIO(data)).value)
    return lines
