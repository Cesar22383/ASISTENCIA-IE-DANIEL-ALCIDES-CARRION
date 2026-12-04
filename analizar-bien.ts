// Supabase Edge Function: analizar-bien
// Recibe 1 a 3 fotos de un bien y devuelve los datos del
// "Formato de ficha de descripción de los bienes muebles patrimoniales".
// La clave de Gemini se guarda como secreto GEMINI_API_KEY (nunca en la página).

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Cada modelo tiene su propio cupo gratuito diario: si uno se agota, se prueba el siguiente.
const MODELOS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.6-flash",
  "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

const INSTRUCCIONES = `Eres un auxiliar de inventario patrimonial de un colegio público del Perú.
Analiza las fotos de UN SOLO bien mueble (puede haber foto del bien completo y fotos de sus etiquetas).
Responde SOLO un JSON con estas claves:
- "denominacion": nombre genérico del bien en español, como en un inventario estatal peruano. En MUEBLES indica el material principal. Ejemplos: "Computadora personal portátil", "Unidad central de proceso (CPU)", "Monitor plano", "Tablet", "Cargador de laptop", "Silla de plástico", "Silla de metal con asiento de madera", "Carpeta unipersonal de madera", "Mesa de madera", "Escritorio de melamina", "Estante de metal", "Ventilador de pie", "Pizarra acrílica", "Proyector multimedia", "Impresora", "Teclado", "Mouse", "Parlante".
- "marca": marca visible en el bien o en su etiqueta (ej. "Dell"). Muebles sin marca visible: null.
- "modelo": modelo exacto si está escrito (ej. "Inspiron 3580"). null si no se ve.
- "color": color principal en español (ej. "Plateado", "Negro", "Gris", "Blanco", "Marrón").
- "dimensiones": solo si están escritas en una etiqueta; si no, null.
- "serie": número de serie del FABRICANTE (en Dell es el "Service Tag", 7 caracteres, ej. "BSF6DX2"; en otros "S/N", "Serial No."). null si no se ve.
- "codigo_patrimonial": SOLO el código de la etiqueta PATRIMONIAL del Estado/colegio (normalmente 12 dígitos, con logo del MINEDU, SBN o "Patrimonio"). NO uses el Service Tag, el Express Service Code, los códigos EAN ni UPC de las cajas (códigos de tienda que aparecen junto a "EAN Code" o "UPC Code") ni otros números del fabricante. null si no hay etiqueta patrimonial.
- "estado": uno de "Nuevo", "Bueno", "Regular", "Malo", con este criterio:
   "Nuevo" = sin uso visible (con plásticos o empaque, sin marcas);
   "Bueno" = completo, funcional, solo desgaste leve;
   "Regular" = rayones, manchas, desgaste notorio, piezas flojas o pequeños daños, pero se puede usar;
   "Malo" = roto, rajado, incompleto, oxidado fuerte o no se puede usar.
- "observacion": describe brevemente los daños o el desgaste que justifican el estado (ej. "Respaldo rajado", "Tapa con rayones"), o null si está en buen estado.
- "codigo_servicio": Express Service Code de Dell u otro código del fabricante, o null.
- "anio_fabricacion": año de fabricación SOLO si aparece escrito en alguna etiqueta o caja (ej. "Mfg Date: 2019-12-13" → 2019); si no, null.
- "anio_estimado": SIEMPRE da un número: año aproximado en que se compró el bien. Usa el año de fabricación si se ve; si no, estímalo por el modelo (año de lanzamiento), el diseño y el desgaste visible (ej. silla muy gastada → hace 6-8 años; equipo moderno sin uso → año actual).
- "precio_nuevo_referencial": SIEMPRE da un número (sin texto) con el precio aproximado EN SOLES de un bien NUEVO equivalente en el Perú (mismo tipo, marca/modelo si se conocen). Ej.: laptop de gama media 2500, tablet básica 600, silla de plástico 45, carpeta unipersonal 180, ventilador de pie 120. Es una estimación referencial.
No inventes datos: si algo no se lee con claridad, pon null.`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const responder = (cuerpo: unknown, estado = 200) =>
    new Response(JSON.stringify(cuerpo), { status: estado, headers: { ...CORS, "Content-Type": "application/json" } });

  try {
    const clave = Deno.env.get("GEMINI_API_KEY");
    if (!clave) return responder({ error: "Falta configurar la clave GEMINI_API_KEY en Supabase." }, 500);

    const { imagenes } = await req.json();
    if (!Array.isArray(imagenes) || imagenes.length === 0) return responder({ error: "No llegaron fotos." }, 400);

    const partes: unknown[] = [{ text: INSTRUCCIONES }];
    for (const img of imagenes.slice(0, 3)) {
      const m = String(img).match(/^data:(image\/[a-z]+);base64,(.+)$/);
      if (m) partes.push({ inline_data: { mime_type: m[1], data: m[2] } });
    }

    const errores: string[] = [];
    let cuota = 0;
    for (const modelo of MODELOS) {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": clave },
          body: JSON.stringify({
            contents: [{ role: "user", parts: partes }],
            generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
          }),
        },
      );
      if (!r.ok) {
        const t = (await r.text()).replace(/\s+/g, " ");
        if (r.status === 429) cuota++;
        errores.push(`${modelo}: ${r.status} ${t.slice(0, 400)}`);
        continue;
      }
      const d = await r.json();
      const texto = d?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "{}";
      const limpio = texto.replace(/^```json\s*|```\s*$/g, "").trim();
      return responder({ datos: JSON.parse(limpio), modelo });
    }
    if (cuota > 0 && errores.every((e) => / (429|404) /.test(e)))
      return responder({ error: "Se acabó por ahora el cupo gratuito de Gemini.", cuota: true, detalle: errores }, 429);
    return responder({ error: "Gemini está saturado en este momento. Intenta de nuevo en un minuto.", detalle: errores }, 503);
  } catch (e) {
    return responder({ error: "Error: " + (e as Error).message }, 500);
  }
});
