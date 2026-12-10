# -*- coding: utf-8 -*-
"""Dispatcher for PyExporter button in UtilitiesPG.

Acts strictly as the UI launcher according to modular architecture rules.
Designed exclusively for Autodesk Revit 2022+.
"""
__title__ = "PyExporter"
__doc__ = """Version = 1.0
Date    = 23.11.2026
________________________________________________________________
Description:
Open-source batch exporter inspired by DiRoots ProSheets (Revit 2022+).
- Tab 1 (Selección): Switch Sheets/Views/Both, save & load Revit ViewSheetSets
  and JSON sets, direct column-header search/filters, and dynamic custom
  file naming builder from project & element parameters.
- Tab 2 (Formato): Concurrent export to Native PDF (2022+), DWG, DXF & Image.
- Tab 3 (Exportar): Destination & subfolder routing, dual queue + 2D/thumbnail
  previewer, real-time progress bar, and saveable CSV/HTML export reports.
________________________________________________________________
Author: Jos3PG"""

from pyrevit import revit, forms, coreutils
from pyexporter.ui import PyExporterWindow

logger = coreutils.logger.get_logger(__file__)
doc = revit.doc
uidoc = revit.uidoc


def main():
    if not doc:
        forms.alert("No se encontró un documento activo de Revit.", title="PyExporter")
        return

    try:
        revit_ver = int(doc.Application.VersionNumber)
        if revit_ver < 2022:
            forms.alert(
                "PyExporter está diseñado exclusivamente para Autodesk Revit 2022 o superior.\n"
                "Versión detectada: Revit {}.".format(revit_ver),
                title="PyExporter — Versión no soportada"
            )
            return
    except Exception:
        pass

    try:
        window = PyExporterWindow(doc, uidoc)
        window.ShowDialog()
    except Exception as ex:
        logger.error("Error ejecutando PyExporter: {}".format(ex))
        forms.alert(
            "Ocurrió un error inesperado al abrir PyExporter:\n{}".format(ex),
            title="PyExporter - Error"
        )


if __name__ == "__main__":
    main()
