# -*- coding: utf-8 -*-
"""Motor de exportación CAD (DWG y DXF) para Revit 2022+."""

import os
import shutil
import tempfile

try:
    from pyrevit import DB
    from System.Collections.Generic import List
except ImportError:
    DB = None
    List = None

from revit_queries.sheets_and_views import make_element_id


def _set_if_hasattr(obj, attr_name, value):
    if hasattr(obj, attr_name):
        setattr(obj, attr_name, value)


def _resolve_enum(enum_cls, candidates):
    if enum_cls is None:
        return None
    for name in candidates:
        if name and hasattr(enum_cls, name):
            return getattr(enum_cls, name)
    return None


def build_cad_export_options(doc, fmt, cad_cfg):
    """Construye DB.DWGExportOptions o DB.DXFExportOptions con setup base y overrides ProSheets."""
    if DB is None:
        raise RuntimeError("Revit API (DB) no disponible.")

    cfg = cad_cfg or {}
    is_dxf = fmt.upper() == "DXF"
    opts_cls = DB.DXFExportOptions if is_dxf else DB.DWGExportOptions
    setup_name = (cfg.get("setup_name") or "").strip()

    opts = None
    if setup_name and hasattr(opts_cls, "GetPredefinedOptions"):
        try:
            opts = opts_cls.GetPredefinedOptions(doc, setup_name)
        except Exception:
            opts = None

    if opts is None:
        opts = opts_cls()

    # Versión AutoCAD
    ver_map = {
        "ACAD2018": ["R2018", "ACAD2018"],
        "ACAD2013": ["R2013", "ACAD2013"],
        "ACAD2010": ["R2010", "ACAD2010"],
        "ACAD2007": ["R2007", "ACAD2007"],
    }
    ver_key = cfg.get("file_version", "ACAD2018")
    ver_enum = _resolve_enum(DB.ACADVersion, ver_map.get(ver_key, ["R2018", "ACAD2018"]))
    if ver_enum is not None:
        _set_if_hasattr(opts, "FileVersion", ver_enum)

    # Bind / Merge vistas en planos vs XRefs
    merged = bool(cfg.get("merged_views", True))
    _set_if_hasattr(opts, "MergedViews", merged)

    # Unidades de destino
    unit_key = cfg.get("target_unit", "Default")
    if unit_key != "UseSetup":
        unit_enum = _resolve_enum(DB.ExportUnit, [unit_key, "Default"])
        if unit_enum is not None:
            _set_if_hasattr(opts, "TargetUnit", unit_enum)

    # Sistema de coordenadas
    coords_mode = cfg.get("coords_mode", "Internal")
    _set_if_hasattr(opts, "SharedCoords", coords_mode == "Shared")

    # Modo de colores
    color_mode = cfg.get("colors_mode", "IndexColors")
    if color_mode == "TrueColor":
        c_enum = _resolve_enum(DB.ExportColorMode, ["TrueColorPerObject", "TrueColorByView", "IndexColors"])
    elif color_mode == "SpecifiedInView":
        c_enum = _resolve_enum(DB.ExportColorMode, ["TrueColorByView", "IndexColors"])
    else:
        c_enum = _resolve_enum(DB.ExportColorMode, ["IndexColors"])
    if c_enum is not None:
        _set_if_hasattr(opts, "Colors", c_enum)

    # Sólidos 3D
    solids_mode = cfg.get("solids_mode", "Polymesh")
    s_enum = _resolve_enum(DB.SolidGeometry, [solids_mode, "Polymesh"])
    if s_enum is not None:
        _set_if_hasattr(opts, "ExportOfSolids", s_enum)

    # Visibilidad
    _set_if_hasattr(opts, "HideScopeBox", bool(cfg.get("hide_scope_boxes", True)))
    _set_if_hasattr(opts, "HideReferencePlane", bool(cfg.get("hide_ref_planes", True)))
    _set_if_hasattr(opts, "HideUnreferenceViewTags", bool(cfg.get("hide_unreferenced_tags", True)))

    return opts


def _cleanup_pcp_files(directory, prefix_hint=None):
    """Elimina archivos .pcp residuales generados por la exportación CAD."""
    try:
        for fname in os.listdir(directory):
            if fname.lower().endswith(".pcp"):
                if prefix_hint is None or fname.lower().startswith(prefix_hint.lower()):
                    try:
                        os.remove(os.path.join(directory, fname))
                    except OSError:
                        pass
    except Exception:
        pass


def export_single_cad(doc, element_id, fmt, target_full_path, cad_cfg):
    """Exporta un plano o vista a DWG o DXF con el nombre exacto especificado."""
    cfg = cad_cfg or {}
    ext = ".dxf" if fmt.upper() == "DXF" else ".dwg"
    target_dir = os.path.dirname(target_full_path)
    if target_dir and not os.path.exists(target_dir):
        os.makedirs(target_dir)

    base_name = os.path.splitext(os.path.basename(target_full_path))[0]
    view_ids = List[DB.ElementId]()
    view_ids.Add(make_element_id(element_id))

    opts = build_cad_export_options(doc, fmt, cfg)
    clean_pcp = bool(cfg.get("clean_pcp", True))
    merged = bool(cfg.get("merged_views", True))

    if merged:
        # En modo fusionado (Bind), exportar en temp garantiza el nombre exacto en disco
        temp_dir = tempfile.mkdtemp(prefix="pyexporter_cad_")
        try:
            ok = doc.Export(temp_dir, base_name, view_ids, opts)
            if not ok:
                raise RuntimeError("Revit doc.Export devolvió False para {}.".format(fmt.upper()))

            generated = [f for f in os.listdir(temp_dir) if f.lower().endswith(ext)]
            if not generated:
                raise RuntimeError("Revit no generó el archivo {} esperado.".format(ext))

            src_path = os.path.join(temp_dir, generated[0])
            if os.path.exists(target_full_path):
                os.remove(target_full_path)
            shutil.move(src_path, target_full_path)
            return target_full_path
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
    else:
        # En modo XRefs, exportar directamente al destino mantiene las rutas relativas entre planos y vistas
        ok = doc.Export(target_dir, base_name, view_ids, opts)
        if not ok:
            raise RuntimeError("Revit doc.Export devolvió False para {} (XRefs).".format(fmt.upper()))
        if clean_pcp:
            _cleanup_pcp_files(target_dir, prefix_hint=base_name)
        return target_full_path
