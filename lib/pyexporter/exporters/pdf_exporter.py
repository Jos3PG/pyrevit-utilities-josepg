# -*- coding: utf-8 -*-
"""Motor de exportación PDF nativo para Revit 2022+ mediante DB.PDFExportOptions."""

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
from pyexporter.detectors.titleblock_detector import collect_element_ids_outside_titleblock

FEET_PER_MM = 1.0 / 304.8


def _set_if_hasattr(obj, attr_name, value):
    if hasattr(obj, attr_name):
        setattr(obj, attr_name, value)


def _resolve_enum(enum_cls, name, default_member=None):
    if enum_cls is None:
        return None
    if name and hasattr(enum_cls, name):
        return getattr(enum_cls, name)
    if default_member and hasattr(enum_cls, default_member):
        return getattr(enum_cls, default_member)
    return None


def build_pdf_export_options(pdf_cfg, item_meta=None, combine=False, file_name="Export"):
    """Construye y configura DB.PDFExportOptions equivalente a ProSheets (Revit 2022+)."""
    if DB is None:
        raise RuntimeError("Revit API (DB) no disponible.")

    cfg = pdf_cfg or {}
    opts = DB.PDFExportOptions()
    opts.Combine = bool(combine)
    opts.FileName = file_name

    # Tamaño de papel
    paper_mode = cfg.get("paper_size", "Auto")
    if paper_mode == "Auto":
        if combine:
            # En PDF combinado, Default hace que Revit use el formato de cada cajetín
            paper_enum = _resolve_enum(DB.ExportPaperFormat, "Default")
        else:
            detected_enum = (item_meta or {}).get("revit_paper_format") or "Default"
            paper_enum = _resolve_enum(DB.ExportPaperFormat, detected_enum, "Default")
    else:
        paper_enum = _resolve_enum(DB.ExportPaperFormat, paper_mode, "Default")
    if paper_enum is not None:
        _set_if_hasattr(opts, "PaperFormat", paper_enum)

    # Orientación
    orient_mode = cfg.get("orientation", "Auto")
    if orient_mode == "Auto":
        if combine:
            orient_enum = _resolve_enum(DB.PageOrientationType, "Auto")
        else:
            det_orient = (item_meta or {}).get("orientation") or "Auto"
            orient_enum = _resolve_enum(DB.PageOrientationType, det_orient, "Auto")
    else:
        orient_enum = _resolve_enum(DB.PageOrientationType, orient_mode, "Auto")
    if orient_enum is not None:
        _set_if_hasattr(opts, "PaperOrientation", orient_enum)

    # Colocación en papel (Center vs LowerLeft con Offset en mm)
    placement = cfg.get("placement", "Center")
    if placement == "Offset":
        place_enum = _resolve_enum(DB.PaperPlacementType, "LowerLeft", "Center")
        if place_enum is not None:
            _set_if_hasattr(opts, "PaperPlacement", place_enum)
        try:
            ox_mm = float(cfg.get("offset_x_mm", 0.0) or 0.0)
            oy_mm = float(cfg.get("offset_y_mm", 0.0) or 0.0)
            _set_if_hasattr(opts, "OriginOffsetX", ox_mm * FEET_PER_MM)
            _set_if_hasattr(opts, "OriginOffsetY", oy_mm * FEET_PER_MM)
        except Exception:
            pass
    else:
        place_enum = _resolve_enum(DB.PaperPlacementType, "Center")
        if place_enum is not None:
            _set_if_hasattr(opts, "PaperPlacement", place_enum)

    # Zoom (100% / personalizado vs Ajustar a página)
    zoom_mode = cfg.get("zoom_mode", "Zoom")
    if zoom_mode == "Zoom":
        z_enum = _resolve_enum(DB.ZoomType, "Zoom")
        if z_enum is not None:
            _set_if_hasattr(opts, "ZoomType", z_enum)
        try:
            pct = int(cfg.get("zoom_percentage", 100) or 100)
            _set_if_hasattr(opts, "ZoomPercentage", max(1, min(1000, pct)))
        except Exception:
            pass
    else:
        z_enum = _resolve_enum(DB.ZoomType, "FitToPage")
        if z_enum is not None:
            _set_if_hasattr(opts, "ZoomType", z_enum)

    # Procesamiento Vectorial vs Ráster
    processing = cfg.get("processing", "Vector")
    _set_if_hasattr(opts, "AlwaysUseRaster", processing == "Raster")

    # Calidad Ráster
    raster_q = cfg.get("raster_quality", "High")
    rq_enum = _resolve_enum(DB.RasterQualityType, raster_q, "High")
    if rq_enum is not None:
        _set_if_hasattr(opts, "RasterQuality", rq_enum)

    # Profundidad de Color
    color_mode = cfg.get("color_depth", "Color")
    cd_enum = _resolve_enum(DB.ColorDepthType, color_mode, "Color")
    if cd_enum is not None:
        _set_if_hasattr(opts, "ColorDepth", cd_enum)

    # Flags de visibilidad y limpieza estilo ProSheets
    _set_if_hasattr(opts, "HideReferencePlane", bool(cfg.get("hide_ref_planes", True)))
    _set_if_hasattr(opts, "HideUnreferencedViewTags", bool(cfg.get("hide_unreferenced_tags", True)))
    _set_if_hasattr(opts, "HideScopeBoxes", bool(cfg.get("hide_scope_boxes", True)))
    _set_if_hasattr(opts, "HideCropBoundaries", bool(cfg.get("hide_crop_boundaries", True)))
    _set_if_hasattr(opts, "ReplaceHalftoneWithThinLines", bool(cfg.get("replace_halftone", False)))
    _set_if_hasattr(opts, "ViewLinksInBlue", bool(cfg.get("view_links_in_blue", False)))
    _set_if_hasattr(opts, "MaskCoincidentLines", bool(cfg.get("mask_coincident_lines", False)))
    _set_if_hasattr(opts, "StopOnError", bool(cfg.get("stop_on_error", False)))

    return opts


def _export_via_temp_and_move(doc, view_ids, pdf_opts, target_full_path):
    """Exporta en una carpeta temporal aislada y mueve el PDF resultante a la ruta exacta."""
    target_dir = os.path.dirname(target_full_path)
    if target_dir and not os.path.exists(target_dir):
        os.makedirs(target_dir)

    base_name = os.path.splitext(os.path.basename(target_full_path))[0]
    temp_dir = tempfile.mkdtemp(prefix="pyexporter_pdf_")
    try:
        pdf_opts.FileName = base_name
        ok = doc.Export(temp_dir, view_ids, pdf_opts)
        if not ok:
            raise RuntimeError("Revit doc.Export devolvió False al generar PDF.")

        generated = [f for f in os.listdir(temp_dir) if f.lower().endswith(".pdf")]
        if not generated:
            raise RuntimeError("Revit no generó ningún archivo PDF en disco.")

        src_path = os.path.join(temp_dir, generated[0])
        if os.path.exists(target_full_path):
            os.remove(target_full_path)
        shutil.move(src_path, target_full_path)
        return target_full_path
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def _export_with_optional_titleblock_crop(doc, view_ids, pdf_opts, target_full_path, crop_to_titleblock=True):
    """Oculta temporalmente elementos fuera de la carátula durante la exportación y revierte al terminar."""
    if not crop_to_titleblock or getattr(doc, "IsReadOnly", False):
        return _export_via_temp_and_move(doc, view_ids, pdf_opts, target_full_path)

    hide_plan = []
    for eid in view_ids:
        el = doc.GetElement(eid)
        if isinstance(el, DB.ViewSheet):
            outside_ids = collect_element_ids_outside_titleblock(doc, el, db_module=DB)
            if outside_ids:
                hide_plan.append((el, outside_ids))

    if not hide_plan:
        return _export_via_temp_and_move(doc, view_ids, pdf_opts, target_full_path)

    tg = DB.TransactionGroup(doc, "PyExporter: Recorte temporal al formato")
    tg.Start()
    try:
        t = DB.Transaction(doc, "PyExporter: Ocultar elementos fuera de formato")
        t.Start()
        try:
            for sheet, outside_ids in hide_plan:
                id_list = List[DB.ElementId]()
                for out_id in outside_ids:
                    id_list.Add(out_id)
                if id_list.Count > 0:
                    sheet.HideElements(id_list)
            t.Commit()
        except Exception:
            if t.HasStarted() and not t.HasEnded():
                t.RollBack()
            raise

        return _export_via_temp_and_move(doc, view_ids, pdf_opts, target_full_path)
    finally:
        if tg.HasStarted() and not tg.HasEnded():
            tg.RollBack()


def export_single_pdf(doc, element_id, target_full_path, pdf_cfg, item_meta=None):
    """Exporta un único plano o vista a PDF usando la API nativa de Revit 2022+."""
    view_ids = List[DB.ElementId]()
    view_ids.Add(make_element_id(element_id))
    opts = build_pdf_export_options(
        pdf_cfg,
        item_meta=item_meta,
        combine=False,
        file_name=os.path.splitext(os.path.basename(target_full_path))[0],
    )
    crop_to_titleblock = bool((pdf_cfg or {}).get("crop_to_titleblock", True))
    return _export_with_optional_titleblock_crop(
        doc, view_ids, opts, target_full_path, crop_to_titleblock=crop_to_titleblock
    )


def export_combined_pdf(doc, element_ids, target_full_path, pdf_cfg):
    """Exporta múltiples planos/vistas en un único PDF multipágina en el orden recibido."""
    view_ids = List[DB.ElementId]()
    for eid in element_ids:
        view_ids.Add(make_element_id(eid))
    opts = build_pdf_export_options(
        pdf_cfg,
        item_meta=None,
        combine=True,
        file_name=os.path.splitext(os.path.basename(target_full_path))[0],
    )
    crop_to_titleblock = bool((pdf_cfg or {}).get("crop_to_titleblock", True))
    return _export_with_optional_titleblock_crop(
        doc, view_ids, opts, target_full_path, crop_to_titleblock=crop_to_titleblock
    )
