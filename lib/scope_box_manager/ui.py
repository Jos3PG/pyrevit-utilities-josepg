# -*- coding: utf-8 -*-
"""Controlador de ventana WPF + WebView2 para Scope Box Manager."""

import os
import csv
import codecs
from pyrevit import forms, coreutils, revit

from bim_bridge.webview_bridge import WebView2Bridge
from revit_queries.scope_boxes import (
    get_scope_boxes_dashboard_data,
    apply_scope_box_changes,
    create_isolated_3d_view,
    align_active_3d_section_box,
)

logger = coreutils.logger.get_logger(__file__)
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
XAML_PATH = os.path.join(BASE_DIR, "xaml", "ScopeBoxWindow.xaml")
WEB_DIR = os.path.join(BASE_DIR, "web")


class ScopeBoxManagerWindow(forms.WPFWindow):
    """Ventana anfitriona WPF que aloja el dashboard y visor 3D en WebView2."""

    def __init__(self, doc, uidoc=None):
        forms.WPFWindow.__init__(self, XAML_PATH, handle_esc=False)
        self.doc = doc
        self.uidoc = uidoc or revit.uidoc
        self.initial_data = get_scope_boxes_dashboard_data(doc)

        self.Closing += self.on_window_closing

        self.bridge = WebView2Bridge(
            host_container=self.WebViewHost,
            web_folder_path=WEB_DIR,
            on_ready_callback=self.on_frontend_ready,
            app_name="ScopeBoxManager",
            virtual_host="scopebox.pyrevit.local",
        )

        self.bridge.register_handler("refresh_data", self.handle_refresh_data)
        self.bridge.register_handler("apply_changes", self.handle_apply_changes)
        self.bridge.register_handler("create_3d_view", self.handle_create_3d_view)
        self.bridge.register_handler("align_section_box", self.handle_align_section_box)
        self.bridge.register_handler("export_csv", self.handle_export_csv)
        self.bridge.register_handler("close_window", self.handle_close_window)

    def handle_input_key(self, sender, args):
        """Evita que la tecla Escape cierre accidentalmente la ventana."""
        pass

    def on_frontend_ready(self):
        """Envía los datos iniciales del modelo al frontend."""
        self.bridge.send_message("init_data", self.initial_data)

    def handle_refresh_data(self, payload):
        """Recarga datos frescos desde Revit."""
        try:
            fresh = get_scope_boxes_dashboard_data(self.doc)
            self.initial_data = fresh
            self.bridge.send_message("data_refreshed", fresh)
        except Exception as ex:
            logger.error("Error refrescando Scope Boxes: {}".format(ex))
            self.bridge.send_message("toast", {
                "type": "error",
                "message": "Error al recargar datos desde Revit: {}".format(ex)
            })

    def handle_apply_changes(self, payload):
        """Aplica cambios confirmados en Staging dentro de Revit y recarga el modelo."""
        try:
            stats = apply_scope_box_changes(self.doc, payload)
            fresh = get_scope_boxes_dashboard_data(self.doc)
            self.initial_data = fresh
            self.bridge.send_message("changes_applied", {
                "stats": stats,
                "data": fresh
            })
        except Exception as ex:
            logger.error("Error aplicando cambios de Scope Boxes: {}".format(ex))
            self.bridge.send_message("toast", {
                "type": "error",
                "message": "Error al aplicar cambios en Revit: {}".format(ex)
            })

    def handle_create_3d_view(self, payload):
        """Genera una vista 3D aislada en Revit con las Scope Boxes seleccionadas."""
        try:
            sb_ids = payload.get("scope_box_ids", [])
            view_name = payload.get("view_name") or "3D_ScopeBoxes_Isolated"
            close_after = bool(payload.get("close_after", False))

            result = create_isolated_3d_view(self.doc, self.uidoc, sb_ids, view_name)
            self.bridge.send_message("view_3d_created", result)
            if close_after:
                self.Close()
        except Exception as ex:
            logger.error("Error creando vista 3D aislada: {}".format(ex))
            self.bridge.send_message("toast", {
                "type": "error",
                "message": "No se pudo crear la vista 3D: {}".format(ex)
            })

    def handle_align_section_box(self, payload):
        """Alinea la Section Box de la vista 3D activa en Revit a la Scope Box indicada."""
        try:
            sb_id = payload.get("scope_box_id")
            if sb_id is None:
                return
            result = align_active_3d_section_box(self.doc, self.uidoc, int(sb_id))
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Section Box de '{}' alineada a '{}'.".format(
                    result["view_name"], result["scope_box_name"]
                )
            })
        except Exception as ex:
            logger.error("Error alineando Section Box: {}".format(ex))
            self.bridge.send_message("toast", {
                "type": "error",
                "message": str(ex)
            })

    def handle_export_csv(self, payload):
        """Exporta el inventario actual de Scope Boxes a un archivo CSV."""
        try:
            from Microsoft.Win32 import SaveFileDialog
            dlg = SaveFileDialog()
            dlg.Title = "Exportar Inventario de Scope Boxes"
            dlg.Filter = "CSV Files (*.csv)|*.csv"
            dlg.FileName = "ScopeBoxes_Inventory.csv"
            if not dlg.ShowDialog():
                return

            rows = payload.get("rows", [])
            with codecs.open(dlg.FileName, "w", "utf-8-sig") as f:
                writer = csv.writer(f, delimiter=";")
                writer.writerow([
                    "ID", "Nombre", "Workset", "Ancho_m", "Fondo_m", "Alto_m",
                    "Z_Min_m", "Z_Max_m", "Angulo_deg", "Vistas", "Rejillas", "Niveles", "Estado"
                ])
                for r in rows:
                    writer.writerow([
                        r.get("id", ""),
                        r.get("name", ""),
                        r.get("workset_name", ""),
                        r.get("width", ""),
                        r.get("depth", ""),
                        r.get("height", ""),
                        r.get("z_min", ""),
                        r.get("z_max", ""),
                        r.get("angle_deg", ""),
                        r.get("views_count", 0),
                        r.get("grids_count", 0),
                        r.get("levels_count", 0),
                        "Huérfana" if r.get("is_orphan") else "En uso"
                    ])

            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Inventario exportado ({} filas).".format(len(rows))
            })
        except Exception as ex:
            logger.error("Error exportando CSV: {}".format(ex))
            self.bridge.send_message("toast", {
                "type": "error",
                "message": "Error al exportar CSV: {}".format(ex)
            })

    def handle_close_window(self, payload):
        """Cierra la ventana de la herramienta."""
        self.Close()

    def on_window_closing(self, sender, args):
        """Libera el control WebView2 al cerrar."""
        if hasattr(self, "bridge") and self.bridge:
            self.bridge.dispose()
