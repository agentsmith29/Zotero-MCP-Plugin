"""Export with any Zotero export format (Zotero's and Better BibTeX's), as the Export Library dialog does."""

import json
import os
import re
import shutil
import unittest
import xml.dom.minidom

from fixtures import build_library
from mcp_client import LegacySession, evaluate, modern_request

K = {}
S = None
OUT = os.path.join(os.environ.get("TEST_OUT", "/tmp"), "m8")


def setUpModule():
    global S
    K.update(build_library())
    S = LegacySession()
    shutil.rmtree(OUT, ignore_errors=True)
    # A journal abbreviation to check the "Use Journal Abbreviation" option
    S.tool("update_item", {"key": K["smith"], "fields": {"journalAbbreviation": "J. Tests"}})


def export(fmt, **kw):
    args = dict(format=fmt, target_folder=OUT, **kw)
    return S.tool("export_library", args)


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def citekeys(bib):
    return sorted(re.findall(r"^@\w+\{([^,]+),", bib, re.M))


class Formats(unittest.TestCase):
    def test_list(self):
        formats = {f["label"]: f for f in S.tool("list_export_formats")["formats"]}
        for label in ["Better BibTeX", "Better BibLaTeX", "BibTeX", "BibLaTeX", "RIS", "Zotero RDF", "CSL JSON", "Better CSL JSON"]:
            self.assertIn(label, formats)
        self.assertNotIn("Note Markdown", formats)  # note-only formats are not offered, as in the dialog
        bbt = {o["name"]: o for o in formats["Better BibTeX"]["options"]}
        self.assertEqual(bbt["useJournalAbbreviation"]["default"], False)
        self.assertIn("keepUpdated", bbt)
        self.assertEqual(formats["Better BibTeX"]["extension"], "bib")
        self.assertIn("includeAnnotations", {o["name"] for o in formats["Zotero RDF"]["options"]})

    def test_formats_in_tool_definition(self):
        tools = modern_request("tools/list").json()["result"]["tools"]
        desc = next(t for t in tools if t["name"] == "export_library")["inputSchema"]["properties"]["format"]["description"]
        self.assertIn("Better BibTeX (.bib): exportNotes=false", desc)
        self.assertIn("Zotero RDF (.rdf)", desc)


class Export(unittest.TestCase):
    def test_reference_formats(self):
        r = export("Better BibLaTeX", file_name="lib-biblatex")
        self.assertEqual((r["path"], r["entries"]), (os.path.join(OUT, "lib-biblatex.bib"), 6))
        self.assertIn("@article{smithExamplePaper2024,", read(r["path"]))

        r = export("Better BibTeX", options={"useJournalAbbreviation": True}, file_name="lib-abbr")
        self.assertIn("journal = {J. Tests}", read(r["path"]))
        self.assertTrue(r["options"]["useJournalAbbreviation"])
        r = export("Better BibTeX", file_name="lib-full")
        self.assertIn("journal = {Journal of Tests}", read(r["path"]))

        r = export("BibTeX", file_name="lib-zotero-bibtex")
        self.assertEqual(r["entries"], 6)
        self.assertEqual(r["options"]["exportNotes"], True)  # the format's own default

        r = export("zotero rdf", file_name="lib-rdf")  # labels are case-insensitive
        self.assertTrue(r["path"].endswith("lib-rdf.rdf"))
        doc = xml.dom.minidom.parseString(read(r["path"]).encode("utf-8"))
        self.assertGreater(len(doc.getElementsByTagName("z:itemType")), 5)

    def test_other_formats_and_ids(self):
        r = export("RIS", file_name="lib")
        self.assertEqual(r["entries"], 6)
        r = export("Better CSL JSON", file_name="lib")
        self.assertEqual(len(json.loads(read(r["path"]))), 6)
        r = export("9cb70025-a888-4a29-a210-93ec52da40d4", file_name="by-id")  # translator ID of BibTeX
        self.assertEqual(r["format"], "BibTeX")

    def test_scopes(self):
        r = export("Better BibTeX", collection="Project A", file_name="project-a")
        self.assertEqual(citekeys(read(r["path"])), ["arxNoFilesHere2021", "jonesBigBook2020", "leeDeepResult2019", "smithExamplePaper2024"])
        r = export("Better BibTeX", items=[K["smith"], K["lee"]], file_name="two")
        self.assertEqual(citekeys(read(r["path"])), ["leeDeepResult2019", "smithExamplePaper2024"])
        default = export("Better BibTeX", collection=K["R"], overwrite=True)
        self.assertTrue(default["path"].endswith("/Results.bib"))  # Zotero's suggested name

    def test_file_name_and_overwrite(self):
        r = export("Better BibTeX", file_name="named.bib")
        self.assertTrue(r["path"].endswith("/named.bib"))
        e = S.tool("export_library", {"format": "Better BibTeX", "target_folder": OUT, "file_name": "named"}, expect_error=True)
        self.assertIn("overwrite: true", e.text)
        export("Better BibTeX", file_name="named", overwrite=True)

    def test_validation(self):
        e = S.tool("export_library", {"format": "Word", "target_folder": OUT}, expect_error=True)
        self.assertIn("Available:", e.text)
        e = S.tool("export_library", {"format": "Better BibTeX", "target_folder": OUT, "options": {"bogus": True}}, expect_error=True)
        self.assertIn("not an option of Better BibTeX", e.text)
        e = S.tool("export_library", {"format": "Better BibTeX", "target_folder": OUT, "options": {"exportNotes": "yes"}}, expect_error=True)
        self.assertIn("expects a boolean", e.text)
        e = S.tool("export_library", {"format": "RIS", "target_folder": "relative"}, expect_error=True)
        self.assertIn("absolute", e.text)
        e = S.tool("export_library", {"format": "RIS", "target_folder": OUT, "collection": K["A"], "items": [K["smith"]]}, expect_error=True)
        self.assertIn("either collection or items", e.text)

    def test_export_files(self):
        r = export("Zotero RDF", options={"exportFileData": True}, file_name="with-files")
        self.assertEqual(r["folder"], os.path.join(OUT, "with-files"))
        self.assertEqual(r["path"], os.path.join(OUT, "with-files", "with-files.rdf"))
        copied = [n for _, _, names in os.walk(os.path.join(r["folder"], "files")) for n in names]
        self.assertIn("Smith - 2024 - Example Paper.pdf", copied)

    def test_keep_updated(self):
        r = export("Better BibLaTeX", options={"keepUpdated": True}, file_name="auto")
        self.assertIn("keeps this file updated", r["note"])
        ae = evaluate(f"""const ae = Zotero.BetterBibTeX.AutoExport.get({json.dumps(r["path"])});
            return ae ? ae.translatorID : null;""")
        self.assertEqual(ae, "f895aa0d-f28e-47fe-b247-2ea77c6ed583")


if __name__ == "__main__":
    unittest.main()
