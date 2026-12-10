# -*- coding: utf-8 -*-
"""Motor de exportación CAD (DWG y DXF) para Revit 2022+."""

import os
import time
import codecs
import shutil
import tempfile
import subprocess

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
    unit_key = cfg.get("target_unit", "MeterLayout1to1")
    if unit_key == "MeterLayout1to1":
        unit_enum = _resolve_enum(DB.ExportUnit, ["Meter", "Default"])
        if unit_enum is not None:
            _set_if_hasattr(opts, "TargetUnit", unit_enum)
    elif unit_key != "UseSetup":
        unit_enum = _resolve_enum(DB.ExportUnit, [unit_key, "Default"])
        if unit_enum is not None:
            _set_if_hasattr(opts, "TargetUnit", unit_enum)

    # Sistema de coordenadas
    coords_mode = cfg.get("coords_mode", "Internal")
    _set_if_hasattr(opts, "SharedCoords", coords_mode == "Shared")

    # Modo de colores
    color_mode = cfg.get("colors_mode", "SpecifiedInView")
    if color_mode != "UseSetup":
        if color_mode == "TrueColor":
            c_enum = _resolve_enum(DB.ExportColorMode, ["TrueColor", "TrueColorPerObject"])
        elif color_mode == "SpecifiedInView":
            c_enum = _resolve_enum(DB.ExportColorMode, ["TrueColorPerView", "TrueColorByView"])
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


def find_autocad_core_console(search_roots=None):
    """Localiza accoreconsole.exe de AutoCAD (excluyendo DWG TrueView), priorizando la versión más reciente."""
    roots = search_roots
    if roots is None:
        roots = []
        pf = os.environ.get("ProgramFiles") or r"C:\Program Files"
        for base in [r"C:\Program Files\Autodesk", os.path.join(pf, "Autodesk")]:
            if base and base not in roots:
                roots.append(base)

    candidates = []
    for root in roots:
        if not root or not os.path.isdir(root):
            continue
        try:
            subdirs = os.listdir(root)
        except OSError:
            continue
        for name in subdirs:
            low = name.lower()
            if "autocad" in low and "trueview" not in low:
                exe_path = os.path.join(root, name, "accoreconsole.exe")
                if os.path.isfile(exe_path):
                    candidates.append((name, exe_path))

    if not candidates:
        return None
    candidates.sort(key=lambda pair: pair[0].lower(), reverse=True)
    return candidates[0][1]


def _pick_iso_paper_token(paper_size):
    """Normaliza el tamaño de hoja para buscar el medio canónico ISO en AutoCAD."""
    size = str(paper_size or "A1").strip().upper()
    for token in ("A0", "A1", "A2", "A3", "A4"):
        if token in size:
            return token
    return "A1"


def build_autocad_layout_lisp(paper_size="A1", orientation="Landscape"):
    """Genera el script AutoLISP para escalar layouts a mm (1:1) manteniendo Espacio Modelo en metros."""
    iso_token = _pick_iso_paper_token(paper_size)
    is_portrait = str(orientation or "Landscape").strip().lower() == "portrait"
    plot_rot = "0" if is_portrait else "1"
    # Dimensiones de referencia para seleccionar media canónica acorde a orientación
    pref_full = "ISO_full_bleed_" + iso_token
    pref_std = "ISO_" + iso_token

    lines = [
        '(vl-load-com)',
        '(defun pyexp-pick-media (layObj / rawList lst chosen)',
        '  (setq rawList (vl-catch-all-apply \'vlax-invoke (list layObj \'GetCanonicalMediaNames)))',
        '  (if (vl-catch-all-error-p rawList)',
        '    nil',
        '    (progn',
        '      (setq lst (if (= (type rawList) \'LIST) rawList (vlax-safearray->list (vlax-variant-value rawList))))',
        '      (setq chosen nil)',
        '      (foreach m lst',
        '        (if (and (not chosen) (wcmatch (strcase m) (strcase "*' + pref_full + '*")))',
        '          (setq chosen m)',
        '        )',
        '      )',
        '      (if (not chosen)',
        '        (foreach m lst',
        '          (if (and (not chosen) (wcmatch (strcase m) (strcase "*' + pref_std + '*")))',
        '            (setq chosen m)',
        '          )',
        '        )',
        '      )',
        '      chosen',
        '    )',
        '  )',
        ')',
        '(defun pyexp-fix-layouts (/ doc layObj media)',
        '  (setvar "CMDECHO" 0)',
        '  (setvar "FILEDIA" 0)',
        '  (setvar "INSUNITS" 6)',
        '  (setq doc (vla-get-ActiveDocument (vlax-get-acad-object)))',
        '  (foreach lay (layoutlist)',
        '    (setvar "CTAB" lay)',
        '    (command "_.PSPACE")',
        '    (setq ss (ssget "_X" (list (cons 410 lay) \'(-4 . "<NOT") \'(69 . 1) \'(-4 . "NOT>"))))',
        '    (if ss',
        '      (command "_.SCALE" ss "" \'(0.0 0.0 0.0) 1000.0)',
        '    )',
        '    (setq layObj (vla-get-ActiveLayout doc))',
        '    (vl-catch-all-apply \'vla-RefreshPlotDeviceInfo (list layObj))',
        '    (vl-catch-all-apply \'vla-put-ConfigName (list layObj "DWG To PDF.pc3"))',
        '    (setq media (pyexp-pick-media layObj))',
        '    (if media',
        '      (vl-catch-all-apply \'vla-put-CanonicalMediaName (list layObj media))',
        '    )',
        '    (vl-catch-all-apply \'vla-put-PaperUnits (list layObj 1))',
        '    (vl-catch-all-apply \'vla-put-PlotType (list layObj 1))',
        '    (vl-catch-all-apply \'vla-put-CenterPlot (list layObj :vlax-true))',
        '    (vl-catch-all-apply \'vla-put-UseStandardScale (list layObj :vlax-true))',
        '    (vl-catch-all-apply \'vla-put-StandardScale (list layObj 16))',
        '    (vl-catch-all-apply \'vla-put-PlotRotation (list layObj ' + plot_rot + '))',
        '    (command "_.ZOOM" "_E")',
        '  )',
        '  (command "_.QSAVE")',
        '  (princ)',
        ')',
        '(pyexp-fix-layouts)',
    ]
    return "\n".join(lines) + "\n"


def postprocess_dwg_meter_layout_1to1(dwg_path, item_meta=None, console_exe=None, timeout_s=60.0):
    """Post-procesa un DWG en metros para escalar el Layout 1:1 en mm mediante accoreconsole.exe."""
    exe = console_exe or find_autocad_core_console()
    if not exe or not os.path.isfile(exe):
        return False, "Exportado en metros (AutoCAD no detectado; se omitió el ajuste automático de Layout 1:1)"

    meta = item_meta or {}
    paper_size = meta.get("paper_size", "A1")
    orientation = meta.get("orientation", "Landscape")

    temp_dir = tempfile.mkdtemp(prefix="pyexp_acad_")
    try:
        lsp_path = os.path.join(temp_dir, "pyexp_layout.lsp")
        scr_path = os.path.join(temp_dir, "pyexp_run.scr")

        with codecs.open(lsp_path, "w", "utf-8") as f_lsp:
            f_lsp.write(build_autocad_layout_lisp(paper_size=paper_size, orientation=orientation))

        lsp_posix = lsp_path.replace("\\", "/")
        with codecs.open(scr_path, "w", "utf-8") as f_scr:
            f_scr.write('(load "{}")\n\n'.format(lsp_posix))

        creation_flags = 0x08000000 if os.name == "nt" else 0
        proc = subprocess.Popen(
            [exe, "/i", dwg_path, "/s", scr_path],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=creation_flags,
        )

        deadline = time.time() + float(timeout_s)
        while proc.poll() is None:
            if time.time() >= deadline:
                try:
                    proc.kill()
                except Exception:
                    pass
                return False, "Exportado en metros (aviso post-proceso AutoCAD: tiempo de espera agotado)"
            time.sleep(0.2)

        rc = proc.returncode
        if rc == 0:
            return True, "Exportado en metros + Layout 1:1 (mm) ajustado con AutoCAD"
        return False, "Exportado en metros (aviso post-proceso AutoCAD: código salida {})".format(rc)
    except Exception as ex:
        return False, "Exportado en metros (aviso post-proceso AutoCAD: {})".format(ex)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def export_single_cad(doc, element_id, fmt, target_full_path, cad_cfg, item_meta=None, result_info=None):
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

    final_path = None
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
            final_path = target_full_path
        finally:
            shutil.rmtree(temp_dir, ignore_errors=True)
    else:
        # En modo XRefs, exportar directamente al destino mantiene las rutas relativas entre planos y vistas
        ok = doc.Export(target_dir, base_name, view_ids, opts)
        if not ok:
            raise RuntimeError("Revit doc.Export devolvió False para {} (XRefs).".format(fmt.upper()))
        if clean_pcp:
            _cleanup_pcp_files(target_dir, prefix_hint=base_name)
        final_path = target_full_path

    if (
        final_path
        and fmt.upper() == "DWG"
        and cfg.get("target_unit", "MeterLayout1to1") == "MeterLayout1to1"
        and (item_meta is None or item_meta.get("kind", "sheet") == "sheet")
    ):
        _, note = postprocess_dwg_meter_layout_1to1(final_path, item_meta=item_meta)
        if isinstance(result_info, dict) and note:
            result_info["note"] = note

    return final_path
