# -*- coding: utf-8 -*-
"""Dispatcher for Scope Box Manager button in UtilitiesPG.

Acts strictly as the UI launcher according to modular architecture rules.
All query and transaction logic lives in `lib/revit_queries/scope_boxes.py`
and the WebView2 UI controller lives in `lib/scope_box_manager/ui.py`.
"""
__title__ = "Scope Box\nManager"
__doc__ = """Version = 1.0
Date    = 16.11.2026
________________________________________________________________
Description:
Interactive Scope Box Manager powered by WebView2.
- Live 3D/2D embedded spatial preview (rotated boxes, levels, grids).
- Inspect Name, Workset, Element ID, dimensions, and View/Grid/Level dependencies.
- Batch rename (prefix, suffix, find & replace) and batch Workset assignment.
- Safe delete with dependency check and 1-click Orphan Purge.
- Generate dedicated clean 3D view with selected Scope Boxes isolated.
- Align active 3D view Section Box and batch assign Scope Box to Views.
________________________________________________________________
Author: Jos3PG"""

from pyrevit import revit, forms, coreutils
from scope_box_manager.ui import ScopeBoxManagerWindow

logger = coreutils.logger.get_logger(__file__)
doc = revit.doc
uidoc = revit.uidoc


def main():
    if not doc:
        forms.alert("No se encontró un documento activo de Revit.", warn=True)
        return

    try:
        window = ScopeBoxManagerWindow(doc, uidoc)
        window.ShowDialog()
    except Exception as ex:
        logger.error("Error ejecutando Scope Box Manager: {}".format(ex))
        forms.alert(
            "Ocurrió un error inesperado al abrir Scope Box Manager:\n{}".format(ex),
            title="Scope Box Manager - Error",
            error=True
        )


if __name__ == "__main__":
    main()
