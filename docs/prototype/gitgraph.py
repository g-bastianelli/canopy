#!/usr/bin/env python3
"""Vue graphe d'un repo git en une page HTML : toutes les branches, rien d'autre.

    python3 gitgraph.py [repo] [-n 800]    génère la page et l'ouvre dans le navigateur
    python3 gitgraph.py repo -o out.html   écrit la page sans l'ouvrir
    python3 gitgraph.py --test             auto-test du placement des colonnes
"""
import argparse
import html
import os
import re
import subprocess
import sys
import tempfile
import time
import webbrowser

ROW, LANE, PAD, R = 30, 22, 14, 9  # hauteur de ligne, écart entre colonnes, marge, rayon des nœuds
K = ROW // 2  # rayon des virages, doit rester < LANE
REFS_W = 300
COLORS = ["#15a0bf", "#0669f7", "#8e00c2", "#c517b6", "#d90171", "#cd0101", "#f25d2e", "#f2ca33", "#7bd938", "#2ece9d"]
SEP, END = "\x1f", "\x1e"
CLOUD = ('<svg viewBox="0 0 16 16" width="12" height="12"><path fill="currentColor" '
         'd="M4.5 13a3.5 3.5 0 0 1-.4-7A4.5 4.5 0 0 1 12.8 6.5a3.25 3.25 0 0 1-.55 6.5z"/></svg>')


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, check=True).stdout.decode("utf-8", "replace")


def read_commits(repo, n):
    fmt = SEP.join(["%H", "%P", "%D", "%an", "%at", "%s"]) + END
    out = git(repo, "log", "--exclude=refs/stash", "--all", "--topo-order", f"-n{n}", f"--format={fmt}")
    commits = []
    for rec in out.split(END):
        if rec.strip():
            h, p, d, an, at, s = rec.strip("\n").split(SEP)
            commits.append({"hash": h, "parents": p.split(), "refs": d, "author": an, "time": int(at), "subject": s})
    return commits


def free(lanes):
    if None in lanes:
        return lanes.index(None)
    lanes.append(None)
    return len(lanes) - 1


def layout(commits):
    """Place chaque commit dans une colonne. lanes[i] = hash attendu plus bas dans la colonne i."""
    lanes, rows = [], []
    for c in commits:
        h, before = c["hash"], lanes[:]
        col = lanes.index(h) if h in lanes else free(lanes)
        lanes = [None if e == h else e for e in lanes]  # les branches qui attendaient ce commit s'y terminent
        lanes[col] = c["parents"][0] if c["parents"] else None
        for p in c["parents"][1:]:
            if p not in lanes:
                lanes[free(lanes)] = p
        while lanes and lanes[-1] is None:
            lanes.pop()
        rows.append({"col": col, "before": before, "after": lanes[:]})
    return rows


def color(i):
    return COLORS[i % len(COLORS)]


def ink(hex_):
    r, g, b = (int(hex_[k:k + 2], 16) for k in (1, 3, 5))
    return "#1e2028" if 0.299 * r + 0.587 * g + 0.114 * b > 150 else "#fff"


def initials(name):
    return "".join(p[0] for p in re.split(r"[\s._-]+", name) if p)[:2].upper() or "?"


def x(i):
    return PAD + i * LANE


def path(d, lane, extra=""):
    return f'<path d="{d}" stroke="{color(lane)}" {extra}/>'


def draw(commits, rows):
    lines, nodes = [], []
    for r, (c, row) in enumerate(zip(commits, rows)):
        top, mid, bot = r * ROW, r * ROW + K, (r + 1) * ROW
        col, h, cx = row["col"], c["hash"], x(row["col"])
        if c["refs"]:
            lines.append(path(f"M0 {mid}H{cx - R}", col, 'opacity=".45" stroke-width="1.5"'))
        for i, e in enumerate(row["before"]):
            if not e:
                continue
            if e != h:
                lines.append(path(f"M{x(i)} {top}V{bot}", i))
            elif i == col:
                lines.append(path(f"M{cx} {top}V{mid}", i))
            else:  # branche partie de ce commit : descend puis tourne vers le nœud
                s = 1 if cx > x(i) else -1
                lines.append(path(f"M{x(i)} {top}Q{x(i)} {mid} {x(i) + s * K} {mid}H{cx}", i))
        for k, p in enumerate(c["parents"]):
            j = col if k == 0 else row["after"].index(p)
            if j == col:
                lines.append(path(f"M{cx} {mid}V{bot}", col))
            else:  # merge : part à l'horizontale puis descend dans la colonne du parent
                s = 1 if x(j) > cx else -1
                lines.append(path(f"M{cx} {mid}H{x(j) - s * K}Q{x(j)} {mid} {x(j)} {bot}", j))
        if len(c["parents"]) > 1:
            nodes.append(f'<circle cx="{cx}" cy="{mid}" r="5" fill="#1e2028" stroke="{color(col)}" stroke-width="2.5"/>')
        else:
            nodes.append(f'<circle cx="{cx}" cy="{mid}" r="{R}" fill="{color(col)}"/>'
                         f'<text x="{cx}" y="{mid}" dy=".35em" fill="{ink(color(col))}">{html.escape(initials(c["author"]))}</text>')
    return "".join(lines), "".join(nodes)


def pills(refs, remotes):
    head, local, remote, tags = None, [], [], []
    for ref in filter(None, refs.split(", ")):
        if ref.startswith("HEAD -> "):
            head = ref[8:]
        elif ref == "HEAD":
            head = "HEAD"
        elif ref.startswith("tag: "):
            tags.append(ref[5:])
        elif ref.split("/")[0] in remotes:
            if not ref.endswith("/HEAD"):
                remote.append(ref)
        else:
            local.append(ref)
    items = []
    for b in ([head] if head else []) + local:
        mirrors = {f"{rm}/{b}" for rm in remotes} & set(remote)
        remote = [r for r in remote if r not in mirrors]
        items.append(("head" if b == head else "", b, bool(mirrors)))
    items += [("remote", r, True) for r in remote] + [("tag", t, False) for t in tags]
    out = [f'<span class="pill {cls}" title="{html.escape(label)}">{CLOUD if cloud else ""}{html.escape(label)}</span>'
           for cls, label, cloud in items[:1]]
    if len(items) > 1:
        rest = html.escape("\n".join(label for _, label, _ in items[1:]))
        out.append(f'<span class="pill more" title="{rest}">+{len(items) - 1}</span>')
    return "".join(out)


CSS = """
:root { --bg:#1e2028; --bg2:#262932; --line:#323641; --fg:#d7dae0; --dim:#7d8494; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:13px/1.2 -apple-system, BlinkMacSystemFont, Inter, system-ui, sans-serif; }
header { position:sticky; top:0; z-index:3; background:var(--bg2); border-bottom:1px solid var(--line); }
.top { display:flex; align-items:baseline; gap:14px; padding:14px 16px 8px; }
.top h1 { margin:0; font-size:15px; font-weight:650; }
.top .cur { color:var(--fg); font-weight:600; }
.top span { color:var(--dim); font-size:12px; }
.cols, .row { display:flex; align-items:center; }
.cols { height:26px; color:var(--dim); font-size:10.5px; font-weight:600; text-transform:uppercase; letter-spacing:.07em; }
.row { height:%dpx; }
.row:hover { background:#ffffff0c; }
.refs { width:%dpx; flex:none; display:flex; justify-content:flex-end; gap:4px; padding:0 10px 0 16px; overflow:hidden; }
.g { flex:none; }
.msg { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:0 16px 0 6px; }
.merge .msg { color:var(--dim); }
.who { width:170px; flex:none; color:var(--dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.when { width:130px; flex:none; color:var(--dim); padding-right:16px; text-align:right; font-variant-numeric:tabular-nums; }
.body { position:relative; }
.body > svg { position:absolute; top:0; left:%dpx; z-index:1; pointer-events:none; }
.pill { max-width:200px; height:20px; padding:0 7px; border-radius:4px; font-size:11.5px; font-weight:550; line-height:18px;
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; color:var(--fg);
        background:color-mix(in srgb, var(--c) 26%%, var(--bg)); border:1px solid color-mix(in srgb, var(--c) 75%%, transparent); }
.pill svg { vertical-align:-2px; margin-right:4px; opacity:.8; }
.pill.head { background:var(--c); color:var(--ink); font-weight:700; }
.pill.remote { background:transparent; color:var(--dim); }
.pill.tag { border-radius:10px; background:var(--bg2); border-color:var(--line); }
.pill.more { flex:none; background:var(--bg2); border-color:var(--line); color:var(--dim); }
footer { padding:14px 16px 24px; color:var(--dim); font-size:12px; }
""" % (ROW, REFS_W, REFS_W)


def render(repo, name, commits, rows, n):
    remotes = set(git(repo, "remote").split())
    branch = git(repo, "branch", "--show-current").strip() or "HEAD détachée"
    nb = len(git(repo, "for-each-ref", "--format=x", "refs/heads").split())
    width = PAD * 2 + LANE * (max((max(len(r["before"]), len(r["after"]), r["col"] + 1) for r in rows), default=1) - 1)
    lines, nodes = draw(commits, rows)
    body = []
    for c, row in zip(commits, rows):
        col = color(row["col"])
        when = time.strftime("%d/%m/%y %H:%M", time.localtime(c["time"]))
        tip = html.escape(f'{c["hash"][:10]} · {c["author"]} · {when}\n{c["subject"]}')
        cls = "row merge" if len(c["parents"]) > 1 else "row"
        body.append(f'<div class="{cls}" style="--c:{col};--ink:{ink(col)}" title="{tip}">'
                    f'<div class="refs">{pills(c["refs"], remotes)}</div><div class="g" style="width:{width}px"></div>'
                    f'<div class="msg">{html.escape(c["subject"])}</div><div class="who">{html.escape(c["author"])}</div>'
                    f'<div class="when">{when}</div></div>')
    more = f"<footer>Limité aux {n} commits les plus récents (option -n pour en voir plus).</footer>" if len(commits) >= n else ""
    return f"""<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>{html.escape(name)} · graphe</title><style>{CSS}</style></head>
<body><header><div class="top"><h1>{html.escape(name)}</h1><span class="cur">{html.escape(branch)}</span>
<span>{nb} branches locales · {len(commits)} commits</span></div>
<div class="cols"><div class="refs">Branche / tag</div><div class="g" style="width:{width}px">Graphe</div>
<div class="msg">Message</div><div class="who">Auteur</div><div class="when">Date</div></div></header>
<div class="body"><svg width="{width}" height="{len(rows) * ROW}"><g fill="none" stroke-width="2" stroke-linecap="round">{lines}</g>
<g font-size="8" font-weight="700" text-anchor="middle" font-family="-apple-system, system-ui, sans-serif">{nodes}</g></svg>
{"".join(body)}</div>{more}</body></html>"""


def selftest():
    def c(h, *p):
        return {"hash": h, "parents": list(p), "refs": "", "author": "Ada Lovelace"}
    # E : branche partie de B ; D : merge de C dans B ; B et C partent de A
    commits = [c("E", "B"), c("D", "B", "C"), c("C", "A"), c("B", "A"), c("A")]
    rows = layout(commits)
    assert [r["col"] for r in rows] == [0, 1, 2, 0, 0], rows
    assert rows[3]["before"] == ["B", "B", "A"], rows[3]
    assert rows[4]["before"] == ["A", None, "A"] and rows[4]["after"] == [], rows[4]
    assert draw(commits, rows)[1].count("<circle") == 5
    assert initials("g-bastianelli") == "GB" and initials("") == "?"
    print("ok")


def main():
    ap = argparse.ArgumentParser(description="Vue graphe HTML d'un repo git.")
    ap.add_argument("repo", nargs="?", default=".")
    ap.add_argument("-n", type=int, default=800, help="nombre max de commits (défaut : 800)")
    ap.add_argument("-o", help="fichier de sortie ; sans -o, la page s'ouvre dans le navigateur")
    ap.add_argument("--test", action="store_true", help="auto-test du placement des colonnes")
    a = ap.parse_args()
    if a.test:
        return selftest()
    try:
        name = os.path.basename(git(a.repo, "rev-parse", "--show-toplevel").strip())
        commits = read_commits(a.repo, a.n)
        page = render(a.repo, name, commits, layout(commits), a.n)
    except subprocess.CalledProcessError as e:
        sys.exit(e.stderr.decode("utf-8", "replace").strip())
    out = a.o or os.path.join(tempfile.gettempdir(), f"gitgraph-{name}.html")
    with open(out, "w", encoding="utf-8") as f:
        f.write(page)
    if a.o:
        print(out)
    else:
        webbrowser.open("file://" + out)


if __name__ == "__main__":
    main()
