# Contrato de salida JSON (`linkedin_crawl_result_*.json`)

## Alcance

Este documento define el contrato del JSON exportado por la extensi�n para compartir con otros sistemas.

- Patr�n de nombre de archivo: `linkedin_crawl_result_YYYYMMDD-HHMMSS.json` (`src/shared/export.js:41`)
- Formato del archivo: **array JSON** de items (`src/shared/export.js:33`)
- Modos de export:
  - **Raw**: campos base (`src/shared/export.js:20`)
  - **Enriched**: campos base + se�al de autor (`src/shared/export.js:24`)

## Estructura general

```json
[
  {
    "link": "https://www.linkedin.com/feed/update/...",
    "author": "Nombre Apellido",
    "author_profile_url": "https://www.linkedin.com/in/...",
    "author_network_proximity": "1st",
    "reposted_by": null,
    "post_text": "Texto del post...",
    "posted_time": "4h",
    "is_repost": false,
    "type": "organic",
    "extracted_at": "2026-04-30T18:22:11.000Z",
    "comment_count": 12,
    "comment_count_text": "12 comments",
    "reaction_count": 1200,
    "reaction_count_text": "1.2K reactions",
    "interest_validation": {
      "status": "pending",
      "source": "gemini",
      "attempts": 0,
      "validated_at": null,
      "error": null,
      "retry_after_ms": null,
      "retry_after_until": null
    },
    "ranking": 1
  }
]
```

## Campos base (Raw y Enriched)

| Campo                      | Tipo                | Nullable | Descripci�n                                          |
| -------------------------- | ------------------- | -------- | ---------------------------------------------------- |
| `link`                     | `string`            | S�       | URL del post.                                        |
| `author`                   | `string`            | S�       | Autor del post (normalizado por extractor).          |
| `author_profile_url`       | `string`            | S�       | URL de perfil del autor (`/in/` o `/company/`).      |
| `author_network_proximity` | `string`            | S�       | Etiqueta visible de proximidad del autor o `null`.   |
| `reposted_by`              | `string`            | S�       | Actor que reposte�/shared, si aplica.                |
| `post_text`                | `string`            | S�       | Texto del post extra�do del bloque expandible.       |
| `posted_time`              | `string`            | S�       | Tiempo relativo de LinkedIn (ej. `4h`, `2w`).        |
| `is_repost`                | `boolean`           | No       | Marca si es repost/share detectado.                  |
| `type`                     | `string`            | No       | Tipo de post. En MVP: `"organic"`.                   |
| `extracted_at`             | `string` (ISO-8601) | S�       | Timestamp de extracci�n.                             |
| `comment_count`            | `number`            | S�       | Conteo parseado de comentarios.                      |
| `comment_count_text`       | `string`            | S�       | Texto original de comentarios detectado en UI.       |
| `reaction_count`           | `number`            | S�       | Conteo parseado de reacciones.                       |
| `reaction_count_text`      | `string`            | S�       | Texto original de reacciones detectado en UI.        |
| `interest_validation`      | `object`            | S�       | Resultado de validaci�n AI por item.                 |
| `ranking`                  | `number`            | S�       | Posici�n priorizada por AI para posts seleccionados. |

## Campos adicionales de Enriched

Estos campos aparecen en export enriquecido:

| Campo              | Tipo                                       | Nullable | Descripci�n                                       |
| ------------------ | ------------------------------------------ | -------- | ------------------------------------------------- |
| `author_role`      | `string`                                   | S�       | Rol/t�tulo del autor extra�do en enriquecimiento. |
| `author_followers` | `number`                                   | S�       | Seguidores del autor, normalizados a entero.      |
| `author_weight`    | `"high" \| "medium" \| "low" \| "trivial"` | No       | Se�al de prioridad del autor.                     |

## Objeto `interest_validation`

Cuando est� presente, su contrato es:

| Campo               | Tipo                | Nullable | Valores esperados                                                  |
| ------------------- | ------------------- | -------- | ------------------------------------------------------------------ |
| `status`            | `string`            | No       | `pending`, `interested`, `not_interested`, `unknown`, `unresolved` |
| `source`            | `string`            | No       | `gemini`                                                           |
| `attempts`          | `number`            | No       | `>= 0`                                                             |
| `validated_at`      | `string` (ISO-8601) | S�       | Fecha/hora de �ltima validaci�n                                    |
| `error`             | `string`            | S�       | Error de validaci�n, si aplica                                     |
| `retry_after_ms`    | `number`            | S�       | Backoff sugerido en milisegundos                                   |
| `retry_after_until` | `string` (ISO-8601) | S�       | Timestamp hasta el pr�ximo intento                                 |

## Reglas operativas de contrato

- Export serializa �nicamente arrays de items, sin wrapper de objeto (`src/shared/export.js:33`).
- `is_repost` siempre se fuerza a booleano en export (`src/shared/export.js:9`).
- `type` cae a `"organic"` si falta (`src/shared/export.js:10`).
- `author_network_proximity` siempre se exporta y conserva la etiqueta visible del autor o `null` si no puede resolverse con claridad.
- Enriched agrega `author_weight`; si no hay datos, puede quedar `"trivial"` (`src/shared/export.js:29`, `src/shared/author-weight.js:124`).
- En `buildNormalizedItem`, el valor inicial de `author_weight` es `"low"`; enrichment puede recalcularlo (`src/shared/extractor.js:690`, `src/shared/author-weight.js:100`).
- `interest_validation` puede venir `null` en export, aunque el estado interno inicial lo crea como `pending` (`src/shared/export.js:16`, `src/shared/state.js:555`).
- `ranking` solo aparece en posts seleccionados por la etapa de priorizaci�n. Los posts no rankeados no deben serializar el campo.

## Criterios de clasificaci�n `author_weight`

Orden de decisi�n (`src/shared/author-weight.js:100`):

1. Si `author_followers >= 10000` => `high`
2. Si `author_followers >= 2000` => `medium`
3. Si `author_followers > 0` => `low`
4. Si no hay followers parseables:
   - roles ejecutivos/fundadores/partner/head/vp => `high`
   - director/principal/staff/lead/manager/architect => `medium`
5. Caso contrario => `trivial`

## Ejemplos m�nimos v�lidos

### Raw

```json
[
  {
    "link": "https://www.linkedin.com/feed/update/urn:li:activity:123",
    "author": "Ada Lovelace",
    "author_profile_url": "https://www.linkedin.com/in/ada-lovelace",
    "author_network_proximity": null,
    "reposted_by": null,
    "post_text": "Post de ejemplo",
    "posted_time": "4h",
    "is_repost": false,
    "type": "organic",
    "extracted_at": "2026-05-01T10:00:00.000Z",
    "comment_count": null,
    "comment_count_text": null,
    "reaction_count": null,
    "reaction_count_text": null,
    "interest_validation": null
  }
]
```

### Enriched

```json
[
  {
    "link": "https://www.linkedin.com/feed/update/urn:li:activity:123",
    "author": "Ada Lovelace",
    "author_profile_url": "https://www.linkedin.com/in/ada-lovelace",
    "author_network_proximity": "Following",
    "reposted_by": null,
    "post_text": "Post de ejemplo",
    "posted_time": "4h",
    "is_repost": false,
    "type": "organic",
    "extracted_at": "2026-05-01T10:00:00.000Z",
    "comment_count": 12,
    "comment_count_text": "12 comments",
    "reaction_count": 1200,
    "reaction_count_text": "1.2K reactions",
    "interest_validation": {
      "status": "interested",
      "source": "gemini",
      "attempts": 1,
      "validated_at": "2026-05-01T10:01:00.000Z",
      "error": null,
      "retry_after_ms": null,
      "retry_after_until": null
    },
    "ranking": 1,
    "author_role": "Founder",
    "author_followers": 12500,
    "author_weight": "high"
  }
]
```

