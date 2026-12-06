"""
Grey Swan detection engine: finds statements (consent, and later COI, funding,
ethics...) by meaning-like rules instead of single keywords.

The word lists and rules live in detection/statements.yaml, so new wordings can
be added without touching this code. Each sentence is tagged with yes/no
categories, then each statement's named detectors (small formulas such as
'consent_word & (!advice | done)') decide whether the sentence is that
statement. Every hit records the detector that fired and the sentence itself,
so reports can show their evidence.

Ideas from ODDPub (sentence categories combined by formulas, word lists kept in
YAML) and rtransparent (many small named detectors, then exclusions). This is an
independent implementation: no code from either project is used.

    from detect import find
    hits = find("consent", sentences)      # list of Hit(sentence, detector, details)
"""

import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

HERE = Path(__file__).parent
RULES_FILE = HERE / "detection" / "statements.yaml"


@dataclass
class Hit:
    sentence: str
    detector: str                                   # name of the rule that found it
    details: list = field(default_factory=list)     # detail tags present, e.g. ["written"]


# ---------------------------------------------------------------------------
# Formulas: tag names joined by & | ! and brackets. Parsed once into a small tree
# (never evaluated with eval()), so a typo in the YAML gives a clear error.
# ---------------------------------------------------------------------------
TOKEN = re.compile(r"\s*(\(|\)|&|\||!|[A-Za-z_][A-Za-z0-9_]*)")


def _tokens(formula):
    pos, out = 0, []
    formula = formula.strip()
    while pos < len(formula):
        m = TOKEN.match(formula, pos)
        if not m:
            raise ValueError(f"Cannot read formula '{formula}' at: {formula[pos:]!r}")
        out.append(m.group(1))
        pos = m.end()
    return out


def parse_formula(formula, known):
    """Turn 'a & (!b | c)' into a nested tuple tree. `known` is the set of tag names."""
    toks = _tokens(formula)
    i = 0

    def peek():
        return toks[i] if i < len(toks) else None

    def take():
        nonlocal i
        i += 1
        return toks[i - 1]

    def expr():                       # expr := term ('|' term)*
        node = term()
        while peek() == "|":
            take()
            node = ("or", node, term())
        return node

    def term():                       # term := factor ('&' factor)*
        node = factor()
        while peek() == "&":
            take()
            node = ("and", node, factor())
        return node

    def factor():                     # factor := '!' factor | '(' expr ')' | name
        tok = take() if peek() is not None else None
        if tok == "!":
            return ("not", factor())
        if tok == "(":
            node = expr()
            if peek() != ")":
                raise ValueError(f"Missing ')' in formula '{formula}'")
            take()
            return node
        if tok is None or tok in "&|)":
            raise ValueError(f"Formula '{formula}' is incomplete")
        if tok not in known:
            raise ValueError(f"Unknown tag '{tok}' in formula '{formula}'")
        return ("tag", tok)

    tree = expr()
    if peek() is not None:
        raise ValueError(f"Unexpected '{peek()}' in formula '{formula}'")
    return tree


def evaluate(tree, tags):
    kind = tree[0]
    if kind == "tag":
        return tags.get(tree[1], False)
    if kind == "not":
        return not evaluate(tree[1], tags)
    if kind == "and":
        return evaluate(tree[1], tags) and evaluate(tree[2], tags)
    return evaluate(tree[1], tags) or evaluate(tree[2], tags)


# ---------------------------------------------------------------------------
# Loading the rules
# ---------------------------------------------------------------------------
class Engine:
    def __init__(self, data):
        self.tags = {name: [re.compile(p, re.IGNORECASE) for p in patterns]
                     for name, patterns in (data.get("tags") or {}).items()}
        self.near = {}
        for name, spec in (data.get("near") or {}).items():
            for side in ("a", "b"):
                if spec[side] not in self.tags:
                    raise ValueError(f"near '{name}': unknown tag '{spec[side]}'")
            self.near[name] = (spec["a"], spec["b"], int(spec.get("words", 10)))
        known = set(self.tags) | set(self.near)
        self.statements = {}
        for name, spec in (data.get("statements") or {}).items():
            detectors = {d: parse_formula(f, known) for d, f in spec["detectors"].items()}
            details = list(spec.get("details") or [])
            for d in details:
                if d not in known:
                    raise ValueError(f"statement '{name}': unknown detail tag '{d}'")
            self.statements[name] = (detectors, details)

    def _positions(self, tag, sentence):
        """Word positions where the tag's patterns match."""
        return [len(sentence[:m.start()].split())
                for rx in self.tags[tag] for m in rx.finditer(sentence)]

    def tag_sentence(self, sentence):
        """{tag name: True/False} for one sentence."""
        tags = {name: any(rx.search(sentence) for rx in rxs) for name, rxs in self.tags.items()}
        for name, (a, b, words) in self.near.items():
            tags[name] = (tags[a] and tags[b] and
                          any(abs(i - j) <= words
                              for i in self._positions(a, sentence) for j in self._positions(b, sentence)))
        return tags

    def find(self, statement, sentences):
        detectors, details = self.statements[statement]
        hits = []
        for s in sentences:
            if not s.strip():
                continue
            tags = self.tag_sentence(s)
            for name, tree in detectors.items():
                if evaluate(tree, tags):
                    hits.append(Hit(s.strip(), name, [d for d in details if tags.get(d)]))
                    break                 # one hit per sentence: the first detector that fires
        return hits


_engine = None


def engine():
    """The rules from detection/statements.yaml, loaded once."""
    global _engine
    if _engine is None:
        _engine = Engine(yaml.safe_load(RULES_FILE.read_text(encoding="utf-8")) or {})
    return _engine


def find(statement, sentences):
    """Sentences that make the given statement, with the detector that found each."""
    return engine().find(statement, sentences)


def any_detail(hits, detail):
    return any(detail in h.details for h in hits)


def quote(sentence, limit=140):
    """A short quotation of the evidence sentence for the report."""
    s = " ".join(sentence.split())
    return f'"{s}"' if len(s) <= limit else f'"{s[:limit].rsplit(" ", 1)[0]}…"'
