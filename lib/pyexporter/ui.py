# -*- coding: utf-8 -*-
"""Controlador de ventana WPF + WebView2 para PyExporter."""

import os
import datetime
from pyrevit import forms, coreutils, revit

import clr
clr.AddReference("System.Windows.Forms")
from System.Windows.Forms import FolderBrowserDialog, DialogResult
from Microsoft.Win32 import SaveFileDialog, OpenFileDialog

from bim_bridge.webview_bridge import WebView2Bridge
from revit_queries.sheets_and_views import (
    get_pyexporter_initial_data,
    save_revit_sheet_set,
    delete_revit_sheet_set,
)
from pyexporter.models import preset_manager, report_generator
from pyexporter.exporters import orchestrator, img_exporter
from pyexporter.exporters.cad_exporter import find_autocad_core_console

logger = coreutils.logger.get_logger(__file__)
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
XAML_PATH = os.path.join(BASE_DIR, "xaml", "PyExporterWindow.xaml")
WEB_DIR = os.path.join(BASE_DIR, "web")


def _pump_wpf_events():
    """Procesa mensajes pendientes de la cola de UI WPF para refrescar barras de progreso."""
    try:
        from System.Windows.Threading import Dispatcher, DispatcherPriority
        from System import Action
        Dispatcher.CurrentDispatcher.Invoke(DispatcherPriority.Background, Action(lambda: None))
    except Exception:
        pass


class PyExporterWindow(forms.WPFWindow):
    """Ventana modal WPF que aloja la interfaz de 3 pestañas de PyExporter en WebView2."""

    def __init__(self, doc, uidoc=None):
        forms.WPFWindow.__init__(self, XAML_PATH, handle_esc=False)
        self.doc = doc
        self.uidoc = uidoc or revit.uidoc
        self.initial_data = get_pyexporter_initial_data(doc)
        self.store_data = preset_manager.load_store()
        self.last_report_rows = []
        self.last_report_summary = {}

        self.Closing += self.on_window_closing

        self.bridge = WebView2Bridge(
            host_container=self.WebViewHost,
            web_folder_path=WEB_DIR,
            on_ready_callback=self.on_frontend_ready,
            app_name="PyExporter",
            virtual_host="pyexporter.pyrevit.local",
        )

        # Registro de acciones del Bridge JSON
        self.bridge.register_handler("refresh_data", self.handle_refresh_data)
        self.bridge.register_handler("save_revit_set", self.handle_save_revit_set)
        self.bridge.register_handler("delete_revit_set", self.handle_delete_revit_set)
        self.bridge.register_handler("save_json_set", self.handle_save_json_set)
        self.bridge.register_handler("delete_json_set", self.handle_delete_json_set)
        self.bridge.register_handler("save_naming_preset", self.handle_save_naming_preset)
        self.bridge.register_handler("save_export_profile", self.handle_save_export_profile)
        self.bridge.register_handler("delete_export_profile", self.handle_delete_export_profile)
        self.bridge.register_handler("export_json_preset", self.handle_export_json_preset)
        self.bridge.register_handler("import_json_preset", self.handle_import_json_preset)
        self.bridge.register_handler("browse_folder", self.handle_browse_folder)
        self.bridge.register_handler("build_manifest", self.handle_build_manifest)
        self.bridge.register_handler("render_preview_thumbnail", self.handle_render_thumbnail)
        self.bridge.register_handler("run_export", self.handle_run_export)
        self.bridge.register_handler("save_report", self.handle_save_report)
        self.bridge.register_handler("open_folder", self.handle_open_folder)
        self.bridge.register_handler("close_window", self.handle_close_window)

    def handle_input_key(self, sender, args):
        """Evita cierres accidentales con Escape mientras se filtra o edita."""
        pass

    def _resolve_last_existing_dir(self):
        """Devuelve la primera ruta reciente guardada que aún exista en disco."""
        recent_paths = (self.store_data or {}).get("recent_paths") or []
        for path in recent_paths:
            if path and os.path.exists(path):
                return path
        return ""

    def _build_init_payload(self):
        payload = dict(self.initial_data or {})
        payload["presets_store"] = self.store_data
        payload["autocad_console_detected"] = bool(find_autocad_core_console())
        payload["last_export_dir"] = self._resolve_last_existing_dir()
        return payload

    def on_frontend_ready(self):
        """Envía el payload inicial al frontend una vez inicializado WebView2."""
        self.bridge.send_message("init_data", self._build_init_payload())

    def handle_refresh_data(self, payload):
        """Recarga planos, vistas, parámetros, sets y presets desde Revit y disco."""
        try:
            self.initial_data = get_pyexporter_initial_data(self.doc)
            self.store_data = preset_manager.load_store()
            self.bridge.send_message("data_refreshed", self._build_init_payload())
        except Exception as ex:
            logger.error("Error recargando PyExporter: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": "Error al recargar: {}".format(ex)})

    def handle_save_revit_set(self, payload):
        """Guarda o actualiza un ViewSheetSet nativo dentro del documento Revit."""
        try:
            name = payload.get("name", "")
            element_ids = payload.get("element_ids", [])
            res = save_revit_sheet_set(self.doc, name, element_ids)
            from revit_queries.sheets_and_views import get_revit_sheet_sets
            self.initial_data["revit_sets"] = get_revit_sheet_sets(self.doc)
            self.bridge.send_message("sets_updated", {
                "revit_sets": self.initial_data["revit_sets"],
                "presets_store": self.store_data,
                "active_set_name": res["name"],
                "active_set_source": "revit",
            })
            verb = "actualizado" if res.get("updated") else "guardado"
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Set de Revit '{}' {} ({} elementos).".format(res["name"], verb, res["count"])
            })
        except Exception as ex:
            logger.error("Error guardando ViewSheetSet: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_delete_revit_set(self, payload):
        """Elimina un ViewSheetSet nativo del documento Revit."""
        try:
            name = payload.get("name", "")
            delete_revit_sheet_set(self.doc, name)
            from revit_queries.sheets_and_views import get_revit_sheet_sets
            self.initial_data["revit_sets"] = get_revit_sheet_sets(self.doc)
            self.bridge.send_message("sets_updated", {
                "revit_sets": self.initial_data["revit_sets"],
                "presets_store": self.store_data,
            })
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Set de Revit '{}' eliminado.".format(name)
            })
        except Exception as ex:
            logger.error("Error eliminando ViewSheetSet: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_save_json_set(self, payload):
        """Guarda o actualiza un Set de selección en JSON local."""
        try:
            name = payload.get("name", "")
            items = payload.get("items", [])
            self.store_data = preset_manager.save_json_selection_set(name, items)
            self.bridge.send_message("sets_updated", {
                "revit_sets": self.initial_data.get("revit_sets", []),
                "presets_store": self.store_data,
                "active_set_name": name,
                "active_set_source": "json",
            })
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Set JSON '{}' guardado ({} elementos).".format(name, len(items))
            })
        except Exception as ex:
            logger.error("Error guardando Set JSON: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_delete_json_set(self, payload):
        """Elimina un Set de selección JSON local."""
        try:
            name = payload.get("name", "")
            self.store_data = preset_manager.delete_json_selection_set(name)
            self.bridge.send_message("sets_updated", {
                "revit_sets": self.initial_data.get("revit_sets", []),
                "presets_store": self.store_data,
            })
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Set JSON '{}' eliminado.".format(name)
            })
        except Exception as ex:
            logger.error("Error eliminando Set JSON: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_save_naming_preset(self, payload):
        """Guarda una regla de nomenclatura personalizada en JSON."""
        try:
            name = payload.get("name", "")
            tokens = payload.get("tokens", [])
            self.store_data = preset_manager.save_naming_preset(name, tokens)
            self.bridge.send_message("store_updated", {"presets_store": self.store_data})
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Fórmula de nombre '{}' guardada.".format(name)
            })
        except Exception as ex:
            logger.error("Error guardando preset de nombre: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_save_export_profile(self, payload):
        """Guarda un perfil completo de configuración."""
        try:
            name = payload.get("name", "")
            config = payload.get("config", {})
            self.store_data = preset_manager.save_export_profile(name, config)
            self.bridge.send_message("store_updated", {"presets_store": self.store_data})
            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Perfil '{}' guardado.".format(name)
            })
        except Exception as ex:
            logger.error("Error guardando perfil: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_delete_export_profile(self, payload):
        try:
            name = payload.get("name", "")
            self.store_data = preset_manager.delete_export_profile(name)
            self.bridge.send_message("store_updated", {"presets_store": self.store_data})
            self.bridge.send_message("toast", {"type": "success", "message": "Perfil '{}' eliminado.".format(name)})
        except Exception as ex:
            logger.error("Error eliminando perfil: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_export_json_preset(self, payload):
        """Exporta un archivo JSON compartible con el Set/Perfil actual."""
        try:
            dlg = SaveFileDialog()
            dlg.Title = "Exportar Configuración / Set a JSON"
            dlg.Filter = "JSON Files (*.json)|*.json"
            dlg.FileName = payload.get("default_name") or "PyExporter_Config.json"
            if dlg.ShowDialog():
                preset_manager.export_profile_to_file(dlg.FileName, payload.get("data", {}))
                self.bridge.send_message("toast", {
                    "type": "success",
                    "message": "Configuración exportada a JSON."
                })
        except Exception as ex:
            logger.error("Error exportando JSON: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_import_json_preset(self, payload):
        """Importa una configuración o Set desde un archivo JSON externo."""
        try:
            dlg = OpenFileDialog()
            dlg.Title = "Importar Configuración / Set desde JSON"
            dlg.Filter = "JSON Files (*.json)|*.json"
            if dlg.ShowDialog():
                data = preset_manager.import_profile_from_file(dlg.FileName)
                self.bridge.send_message("json_imported", {"data": data})
                self.bridge.send_message("toast", {
                    "type": "success",
                    "message": "Configuración importada correctamente."
                })
        except Exception as ex:
            logger.error("Error importando JSON: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_browse_folder(self, payload):
        """Abre el diálogo nativo de Windows para seleccionar la carpeta de exportación."""
        try:
            dlg = FolderBrowserDialog()
            dlg.Description = "Selecciona la carpeta raíz de destino para PyExporter"
            current = (payload.get("current_dir") or "").strip()
            if not (current and os.path.exists(current)):
                current = self._resolve_last_existing_dir()
            if current and os.path.exists(current):
                dlg.SelectedPath = current
            if dlg.ShowDialog() == DialogResult.OK:
                self.store_data = preset_manager.add_recent_path(dlg.SelectedPath)
                self.bridge.send_message("folder_selected", {
                    "path": dlg.SelectedPath,
                    "presets_store": self.store_data,
                })
        except Exception as ex:
            logger.error("Error seleccionando carpeta: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_build_manifest(self, payload):
        """Genera el manifiesto exacto de previsualización para la Pestaña Exportar."""
        try:
            selected_items = payload.get("selected_items", [])
            config = payload.get("config", {})
            project_info = self.initial_data.get("project_info", {})
            manifest = orchestrator.build_export_manifest(selected_items, project_info, config)
            self.bridge.send_message("manifest_built", manifest)
        except Exception as ex:
            logger.error("Error construyendo manifiesto: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_render_thumbnail(self, payload):
        """Renderiza bajo demanda una miniatura PNG del plano o vista seleccionada."""
        try:
            element_id = payload.get("element_id")
            if not element_id:
                return
            data_uri = img_exporter.generate_preview_thumbnail(self.doc, int(element_id), pixel_size=900)
            self.bridge.send_message("preview_thumbnail_ready", {
                "element_id": int(element_id),
                "data_uri": data_uri,
            })
        except Exception as ex:
            logger.error("Error generando miniatura: {}".format(ex))
            self.bridge.send_message("preview_thumbnail_ready", {
                "element_id": payload.get("element_id"),
                "data_uri": None,
                "error": str(ex),
            })

    def handle_run_export(self, payload):
        """Ejecuta el lote de exportación en Revit con progreso en vivo y reporte final."""
        try:
            selected_items = payload.get("selected_items", [])
            config = payload.get("config", {})
            project_info = self.initial_data.get("project_info", {})

            manifest = orchestrator.build_export_manifest(selected_items, project_info, config)
            tasks = manifest.get("tasks", [])
            if not tasks:
                self.bridge.send_message("toast", {
                    "type": "warn",
                    "message": "No hay tareas válidas para exportar."
                })
                return

            output_dir = ((config.get("export") or {}).get("output_dir") or "").strip()
            if output_dir:
                self.store_data = preset_manager.add_recent_path(output_dir)

            def on_progress(prog):
                self.bridge.send_message("export_progress", prog)
                _pump_wpf_events()

            result = orchestrator.execute_export_batch(self.doc, tasks, config, progress_callback=on_progress)
            self.last_report_rows = result.get("report_rows", [])
            self.last_report_summary = result.get("summary", {})
            self.last_report_summary["doc_title"] = self.initial_data.get("doc_title", "Modelo Revit")

            # Auto-guardar reporte CSV si el usuario marcó la casilla
            auto_report_path = ""
            if (config.get("export") or {}).get("auto_save_report") and output_dir:
                ts_tag = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
                auto_report_path = os.path.join(output_dir, "PyExporter_Report_{}.csv".format(ts_tag))
                report_generator.save_report_csv(auto_report_path, self.last_report_rows)

            result["auto_report_path"] = auto_report_path
            result["presets_store"] = self.store_data
            self.bridge.send_message("export_completed", result)
        except Exception as ex:
            logger.error("Error durante exportación por lotes: {}".format(ex))
            self.bridge.send_message("export_failed", {"error": str(ex)})
            self.bridge.send_message("toast", {"type": "error", "message": "Error al exportar: {}".format(ex)})

    def handle_save_report(self, payload):
        """Guarda el reporte de exportación en formato CSV o HTML mediante SaveFileDialog."""
        try:
            rows = payload.get("report_rows") or self.last_report_rows
            if not rows:
                self.bridge.send_message("toast", {
                    "type": "warn",
                    "message": "Aún no hay resultados de exportación para guardar en el reporte."
                })
                return

            summary_meta = payload.get("summary") or self.last_report_summary or {}
            summary_meta["doc_title"] = self.initial_data.get("doc_title", "Modelo Revit")

            ts_tag = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
            dlg = SaveFileDialog()
            dlg.Title = "Guardar Reporte de Exportación — PyExporter"
            dlg.Filter = "CSV (Excel UTF-8) (*.csv)|*.csv|Reporte HTML (*.html)|*.html"
            dlg.FileName = "PyExporter_Report_{}.csv".format(ts_tag)

            default_dir = (payload.get("output_dir") or "").strip()
            if default_dir and os.path.exists(default_dir):
                dlg.InitialDirectory = default_dir

            if not dlg.ShowDialog():
                return

            target_path = dlg.FileName
            if target_path.lower().endswith(".html"):
                report_generator.save_report_html(target_path, rows, summary_meta=summary_meta)
            else:
                report_generator.save_report_csv(target_path, rows)

            self.bridge.send_message("toast", {
                "type": "success",
                "message": "Reporte guardado en: {}".format(os.path.basename(target_path))
            })
        except Exception as ex:
            logger.error("Error guardando reporte: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": "Error guardando reporte: {}".format(ex)})

    def handle_open_folder(self, payload):
        """Abre la carpeta de destino en el Explorador de Windows."""
        try:
            path = (payload.get("path") or "").strip()
            if path and os.path.exists(path):
                os.startfile(path)
            else:
                self.bridge.send_message("toast", {
                    "type": "warn",
                    "message": "La carpeta indicada aún no existe en disco."
                })
        except Exception as ex:
            logger.error("Error abriendo carpeta: {}".format(ex))
            self.bridge.send_message("toast", {"type": "error", "message": str(ex)})

    def handle_close_window(self, payload):
        self.Close()

    def on_window_closing(self, sender, args):
        if hasattr(self, "bridge") and self.bridge:
            self.bridge.dispose()
