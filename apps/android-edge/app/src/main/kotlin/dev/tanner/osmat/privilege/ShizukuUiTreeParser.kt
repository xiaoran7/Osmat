package dev.tanner.osmat.privilege

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Pure-Kotlin XML node parser for Android `uiautomator dump` hierarchies.
 *
 * Author: Tanner
 *
 * Zero `android.util.Xml` dependency so parsing runs identically in Android runtime
 * and pure JVM unit tests. Extracts up to [MAX_ELEMENTS] (`60`) prioritized elements
 * (`#1..#60`, ranked by `editable > clickable > labeled > focused/checked`) with
 * clamped screen bounds, center coordinates, password-node detection, [ParsedUiScreen.findById],
 * and [ParsedUiScreen.findByText].
 */
object ShizukuUiTreeParser {

    const val MAX_ELEMENTS = 60
    private const val MAX_LABEL_CHARS = 120
    private const val MAX_PRIORITY_SCORE = 29

    data class ParsedUiElement(
        val id: Int,
        val text: String,
        val desc: String,
        val cls: String,
        val packageName: String,
        val clickable: Boolean,
        val editable: Boolean,
        val focused: Boolean = false,
        val checked: Boolean = false,
        val bounds: List<Int>,
        val priorityScore: Int = 0,
    ) {
        val x1: Int get() = bounds.getOrElse(0) { 0 }
        val y1: Int get() = bounds.getOrElse(1) { 0 }
        val x2: Int get() = bounds.getOrElse(2) { 0 }
        val y2: Int get() = bounds.getOrElse(3) { 0 }
        val centerX: Int get() = (x1 + x2) / 2
        val centerY: Int get() = (y1 + y2) / 2
    }

    data class ParsedUiScreen(
        val packageName: String,
        val activity: String,
        val width: Int,
        val height: Int,
        val displayId: Int,
        val mode: String,
        val elements: List<ParsedUiElement>,
        val totalElements: Int,
        val hasPasswordNode: Boolean = false,
        val uiTreeNote: String? = null,
        val allRawPackages: Set<String> = emptySet(),
        val allRawVisibleTexts: List<String> = emptyList(),
        val allRawActivities: Set<String> = emptySet(),
    ) {
        fun findById(id: Int): ParsedUiElement? = elements.firstOrNull { it.id == id }

        /**
         * Resolves [query] against [elements]: exact case-insensitive match on `text` or `desc`
         * first (preferring clickable/editable nodes), then substring match (preferring
         * clickable/editable and shortest label).
         */
        fun findByText(query: String): ParsedUiElement? {
            val needle = query.trim()
            if (needle.isEmpty()) return null

            val exact = elements.filter { el ->
                el.text.equals(needle, ignoreCase = true) || el.desc.equals(needle, ignoreCase = true)
            }
            if (exact.isNotEmpty()) {
                return exact.firstOrNull { it.clickable || it.editable } ?: exact.first()
            }

            val partial = elements.filter { el ->
                el.text.contains(needle, ignoreCase = true) || el.desc.contains(needle, ignoreCase = true)
            }
            if (partial.isEmpty()) return null
            return partial.sortedWith(
                compareByDescending<ParsedUiElement> { it.clickable || it.editable }
                    .thenBy { (it.text.ifEmpty { it.desc }).length }
                    .thenBy { it.id },
            ).first()
        }

        fun allPackages(): Set<String> {
            if (allRawPackages.isEmpty()) {
                return if (packageName.isNotBlank()) setOf(packageName) else emptySet()
            }
            return if (packageName.isNotBlank()) allRawPackages + packageName else allRawPackages
        }

        fun allActivities(): Set<String> {
            if (allRawActivities.isEmpty()) {
                return if (activity.isNotBlank()) setOf(activity) else emptySet()
            }
            return if (activity.isNotBlank()) allRawActivities + activity else allRawActivities
        }

        fun allVisibleLabels(): List<String> {
            if (allRawVisibleTexts.isNotEmpty()) return allRawVisibleTexts
            return buildList(elements.size * 2) {
                for (el in elements) {
                    if (el.text.isNotEmpty()) add(el.text)
                    if (el.desc.isNotEmpty()) add(el.desc)
                }
            }
        }

        fun toJson(): JsonObject = buildJsonObject {
            if (packageName.isNotBlank()) {
                put("package", packageName)
                put("packageName", packageName)
            }
            if (activity.isNotBlank()) put("activity", activity)
            put("width", width)
            put("height", height)
            put("displayId", displayId)
            put("mode", mode)
            put("hasPasswordNode", hasPasswordNode)
            put("totalElements", totalElements)
            if (!uiTreeNote.isNullOrBlank()) put("uiTreeNote", uiTreeNote)
            put(
                "elements",
                JsonArray(
                    elements.map { el ->
                        buildJsonObject {
                            put("id", el.id)
                            if (el.text.isNotEmpty()) put("text", el.text)
                            if (el.desc.isNotEmpty()) put("desc", el.desc)
                            if (el.cls.isNotEmpty()) put("cls", el.cls)
                            if (el.packageName.isNotEmpty()) put("packageName", el.packageName)
                            put("clickable", el.clickable)
                            put("editable", el.editable)
                            if (el.focused) put("focused", true)
                            if (el.checked) put("checked", true)
                            put(
                                "bounds",
                                buildJsonArray {
                                    el.bounds.forEach { add(JsonPrimitive(it)) }
                                },
                            )
                            put("centerX", el.centerX)
                            put("centerY", el.centerY)
                        }
                    },
                ),
            )
        }
    }

    private data class RawNode(
        val order: Int,
        val text: String,
        val desc: String,
        val shortClass: String,
        val packageName: String,
        val clickable: Boolean,
        val editable: Boolean,
        val focused: Boolean,
        val checked: Boolean,
        val x1: Int,
        val y1: Int,
        val x2: Int,
        val y2: Int,
    ) {
        /**
         * Strict priority tier ranking: `editable > clickable > labeled > focused/checked`.
         * Using non-overlapping bit weights guarantees an `editable` node ALWAYS ranks above
         * a non-editable `clickable` node, which ALWAYS ranks above a static `labeled` node,
         * which ALWAYS ranks above an unlabeled `focused/checked` node.
         */
        val priorityScore: Int
            get() {
                var score = 0
                if (editable) score += 16
                if (clickable) score += 8
                if (text.isNotEmpty() || desc.isNotEmpty()) score += 4
                if (focused || checked) score += 1
                return score
            }
    }

    private data class DedupKey(
        val x1: Int,
        val y1: Int,
        val x2: Int,
        val y2: Int,
        val text: String,
        val desc: String,
        val editable: Boolean,
        val clickable: Boolean,
    )

    fun parse(
        xml: String,
        width: Int = 1080,
        height: Int = 2400,
        displayId: Int = 0,
        mode: String = "main_screen",
        fallbackPackage: String = "",
        fallbackActivity: String = "",
    ): ParsedUiScreen {
        val xmlStart = xml.indexOf('<')
        val xmlEnd = xml.lastIndexOf('>')
        if (xmlStart < 0 || xmlEnd <= xmlStart) {
            return ParsedUiScreen(
                packageName = fallbackPackage,
                activity = fallbackActivity,
                width = width,
                height = height,
                displayId = displayId,
                mode = mode,
                elements = emptyList(),
                totalElements = 0,
            )
        }

        val candidates = ArrayList<RawNode>(64)
        val rawPackages = LinkedHashSet<String>(8)
        val rawVisibleTexts = LinkedHashSet<String>(64)
        var detectedPackage = ""
        var passwordDetected = false
        var orderCounter = 0
        val boundsScratch = IntArray(4)

        var pos = xmlStart
        while (pos < xmlEnd) {
            val tagStart = xml.indexOf("<node", pos)
            if (tagStart < 0 || tagStart >= xmlEnd) break
            val afterTag = tagStart + 5
            if (afterTag <= xmlEnd && !xml[afterTag].isWhitespace() && xml[afterTag] != '>' && xml[afterTag] != '/') {
                pos = afterTag
                continue
            }
            val tagEnd = findTagClose(xml, afterTag, xmlEnd)
            if (tagEnd < 0) break
            pos = tagEnd + 1

            var enabled = true
            var isPassword = false
            var clickable = false
            var longClickable = false
            var checkable = false
            var checked = false
            var focused = false
            var editableAttr = false
            var pkgRaw = ""
            var boundsRaw = ""
            var textRaw = ""
            var descRaw = ""
            var classRaw = ""

            var cur = afterTag
            while (cur < tagEnd) {
                while (cur < tagEnd && (xml[cur].isWhitespace() || xml[cur] == '/')) cur++
                if (cur >= tagEnd) break
                val nameStart = cur
                while (cur < tagEnd && xml[cur] != '=' && !xml[cur].isWhitespace() && xml[cur] != '/' && xml[cur] != '>') cur++
                val nameEnd = cur
                while (cur < tagEnd && xml[cur].isWhitespace()) cur++
                if (cur >= tagEnd || xml[cur] != '=') continue
                cur++ // skip '='
                while (cur < tagEnd && xml[cur].isWhitespace()) cur++
                if (cur >= tagEnd) break
                val quote = xml[cur]
                if (quote != '"' && quote != '\'') continue
                val valStart = ++cur
                val valEnd = xml.indexOf(quote, valStart)
                if (valEnd < 0 || valEnd > tagEnd) break
                cur = valEnd + 1

                val nameLen = nameEnd - nameStart
                val valLen = valEnd - valStart
                when (nameLen) {
                    4 -> if (xml.regionMatches(nameStart, "text", 0, 4)) {
                        if (valLen > 0) textRaw = xml.substring(valStart, valEnd)
                    }
                    5 -> if (xml.regionMatches(nameStart, "class", 0, 5)) {
                        if (valLen > 0) classRaw = xml.substring(valStart, valEnd)
                    }
                    6 -> if (xml.regionMatches(nameStart, "bounds", 0, 6)) {
                        if (valLen > 0) boundsRaw = xml.substring(valStart, valEnd)
                    }
                    7 -> when {
                        xml.regionMatches(nameStart, "package", 0, 7) -> if (valLen > 0) pkgRaw = xml.substring(valStart, valEnd)
                        xml.regionMatches(nameStart, "enabled", 0, 7) -> enabled = !isLiteralFalse(xml, valStart, valEnd)
                        xml.regionMatches(nameStart, "checked", 0, 7) -> checked = isLiteralTrue(xml, valStart, valEnd)
                        xml.regionMatches(nameStart, "focused", 0, 7) -> focused = isLiteralTrue(xml, valStart, valEnd)
                    }
                    8 -> when {
                        xml.regionMatches(nameStart, "password", 0, 8) -> isPassword = isLiteralTrue(xml, valStart, valEnd)
                        xml.regionMatches(nameStart, "editable", 0, 8) -> editableAttr = isLiteralTrue(xml, valStart, valEnd)
                    }
                    9 -> when {
                        xml.regionMatches(nameStart, "clickable", 0, 9) -> clickable = isLiteralTrue(xml, valStart, valEnd)
                        xml.regionMatches(nameStart, "checkable", 0, 9) -> checkable = isLiteralTrue(xml, valStart, valEnd)
                    }
                    12 -> if (xml.regionMatches(nameStart, "content-desc", 0, 12)) {
                        if (valLen > 0) descRaw = xml.substring(valStart, valEnd)
                    }
                    14 -> if (xml.regionMatches(nameStart, "long-clickable", 0, 14)) {
                        longClickable = isLiteralTrue(xml, valStart, valEnd)
                    }
                }
            }

            if (isPassword) passwordDetected = true
            val pkg = if (pkgRaw.isNotEmpty()) decodeXmlEntities(pkgRaw).trim() else ""
            if (pkg.isNotEmpty() && pkg != "com.android.systemui") {
                rawPackages.add(pkg)
                if (detectedPackage.isEmpty()) {
                    detectedPackage = pkg
                }
            }
            val decodedText = if (textRaw.isEmpty()) "" else decodeXmlEntities(textRaw).trim()
            val decodedDesc = if (descRaw.isEmpty()) "" else decodeXmlEntities(descRaw).trim()
            if (decodedText.isNotEmpty()) rawVisibleTexts.add(decodedText.take(512))
            if (decodedDesc.isNotEmpty()) rawVisibleTexts.add(decodedDesc.take(512))

            val order = ++orderCounter
            if (!enabled || boundsRaw.isEmpty()) continue
            if (!parseBoundsInline(boundsRaw, boundsScratch)) continue
            val clamped = clampBoundsInline(
                boundsScratch[0], boundsScratch[1], boundsScratch[2], boundsScratch[3],
                width, height, boundsScratch,
            )
            if (!clamped) continue

            val cleanText = if (decodedText.isEmpty()) "" else cleanLabel(decodedText)
            val cleanDesc = if (decodedDesc.isEmpty()) "" else cleanLabel(decodedDesc)
            val fullClass = if (classRaw.isEmpty()) "" else decodeXmlEntities(classRaw).trim()
            val lastDot = fullClass.lastIndexOf('.')
            val shortClass = if (lastDot >= 0 && lastDot + 1 < fullClass.length) fullClass.substring(lastDot + 1) else fullClass
            val isClickable = clickable || longClickable
            val isEditable = editableAttr ||
                fullClass.contains("EditText", ignoreCase = true) ||
                shortClass.contains("AutoComplete", ignoreCase = true)

            val hasLabel = cleanText.isNotEmpty() || cleanDesc.isNotEmpty()
            if (!hasLabel && !isClickable && !isEditable && !checkable && !focused && !checked) continue

            candidates.add(
                RawNode(
                    order = order,
                    text = cleanText,
                    desc = cleanDesc,
                    shortClass = shortClass,
                    packageName = pkg,
                    clickable = isClickable || checkable,
                    editable = isEditable,
                    focused = focused,
                    checked = checked,
                    x1 = boundsScratch[0],
                    y1 = boundsScratch[1],
                    x2 = boundsScratch[2],
                    y2 = boundsScratch[3],
                ),
            )
        }

        val resolvedPackage = detectedPackage.ifBlank { fallbackPackage }
        val fallbackOwnerPkg = fallbackPackage.ifBlank {
            fallbackActivity.substringBefore('/', missingDelimiterValue = "")
        }
        val packageChanged = detectedPackage.isNotBlank() &&
            fallbackOwnerPkg.isNotBlank() &&
            !detectedPackage.equals(fallbackOwnerPkg, ignoreCase = true)
        val resolvedActivity = if (packageChanged) "" else fallbackActivity

        // O(N) dedup + 30-bucket top-60 ranking (priorityScore is strictly in 0..29, preserving insertion order within bucket).
        val seen = HashSet<DedupKey>(candidates.size * 2)
        val buckets = arrayOfNulls<ArrayList<RawNode>>(MAX_PRIORITY_SCORE + 1)
        var dedupedCount = 0
        for (node in candidates) {
            val key = DedupKey(node.x1, node.y1, node.x2, node.y2, node.text, node.desc, node.editable, node.clickable)
            if (seen.add(key)) {
                dedupedCount++
                val score = node.priorityScore.coerceIn(0, MAX_PRIORITY_SCORE)
                var bucket = buckets[score]
                if (bucket == null) {
                    bucket = ArrayList(16)
                    buckets[score] = bucket
                }
                bucket.add(node)
            }
        }

        val numbered = ArrayList<ParsedUiElement>(minOf(dedupedCount, MAX_ELEMENTS))
        for (score in MAX_PRIORITY_SCORE downTo 0) {
            val bucket = buckets[score] ?: continue
            for (node in bucket) {
                numbered.add(
                    ParsedUiElement(
                        id = numbered.size + 1,
                        text = node.text,
                        desc = node.desc,
                        cls = node.shortClass,
                        packageName = node.packageName,
                        clickable = node.clickable,
                        editable = node.editable,
                        focused = node.focused,
                        checked = node.checked,
                        bounds = listOf(node.x1, node.y1, node.x2, node.y2),
                        priorityScore = score,
                    ),
                )
                if (numbered.size >= MAX_ELEMENTS) break
            }
            if (numbered.size >= MAX_ELEMENTS) break
        }

        return ParsedUiScreen(
            packageName = resolvedPackage,
            activity = resolvedActivity,
            width = width,
            height = height,
            displayId = displayId,
            mode = mode,
            elements = numbered,
            totalElements = dedupedCount,
            hasPasswordNode = passwordDetected,
            allRawPackages = rawPackages,
            allRawVisibleTexts = rawVisibleTexts.toList(),
        )
    }

    internal fun clampBounds(
        rawX1: Int,
        rawY1: Int,
        rawX2: Int,
        rawY2: Int,
        screenWidth: Int,
        screenHeight: Int,
    ): IntArray? {
        val out = IntArray(4)
        return if (clampBoundsInline(rawX1, rawY1, rawX2, rawY2, screenWidth, screenHeight, out)) out else null
    }

    private fun clampBoundsInline(
        rawX1: Int,
        rawY1: Int,
        rawX2: Int,
        rawY2: Int,
        screenWidth: Int,
        screenHeight: Int,
        out: IntArray,
    ): Boolean {
        if (rawX2 <= rawX1 || rawY2 <= rawY1) return false
        if (screenWidth <= 0 || screenHeight <= 0) {
            out[0] = rawX1; out[1] = rawY1; out[2] = rawX2; out[3] = rawY2
            return true
        }
        val x1 = rawX1.coerceIn(0, screenWidth)
        val y1 = rawY1.coerceIn(0, screenHeight)
        val x2 = rawX2.coerceIn(0, screenWidth)
        val y2 = rawY2.coerceIn(0, screenHeight)
        if (x2 <= x1 || y2 <= y1) return false
        out[0] = x1; out[1] = y1; out[2] = x2; out[3] = y2
        return true
    }

    private fun findTagClose(xml: String, from: Int, limit: Int): Int {
        var i = from
        var quote = '\u0000'
        while (i <= limit) {
            val c = xml[i]
            if (quote != '\u0000') {
                if (c == quote) quote = '\u0000'
            } else if (c == '"' || c == '\'') {
                quote = c
            } else if (c == '>') {
                return i
            }
            i++
        }
        return -1
    }

    private fun isLiteralTrue(s: String, start: Int, end: Int): Boolean =
        end - start == 4 && s.regionMatches(start, "true", 0, 4)

    private fun isLiteralFalse(s: String, start: Int, end: Int): Boolean =
        end - start == 5 && s.regionMatches(start, "false", 0, 5)

    private fun cleanLabel(decoded: String): String {
        val trimmed = decoded.trim()
        if (trimmed.isEmpty()) return ""
        val capped = if (trimmed.length > MAX_LABEL_CHARS) trimmed.substring(0, MAX_LABEL_CHARS) else trimmed
        return if ('\n' in capped) capped.replace('\n', ' ') else capped
    }

    private fun parseBoundsInline(raw: String, out: IntArray): Boolean {
        var i = 0
        val n = raw.length
        while (i < n && raw[i].isWhitespace()) i++
        if (i >= n || raw[i] != '[') return false
        i++
        val x1 = parseIntToken(raw, i, ',')
        if (x1 == Long.MIN_VALUE) return false
        i = (x1 ushr 32).toInt() + 1
        val y1 = parseIntToken(raw, i, ']')
        if (y1 == Long.MIN_VALUE) return false
        i = (y1 ushr 32).toInt() + 1
        if (i >= n || raw[i] != '[') return false
        i++
        val x2 = parseIntToken(raw, i, ',')
        if (x2 == Long.MIN_VALUE) return false
        i = (x2 ushr 32).toInt() + 1
        val y2 = parseIntToken(raw, i, ']')
        if (y2 == Long.MIN_VALUE) return false
        var end = (y2 ushr 32).toInt() + 1
        while (end < n && raw[end].isWhitespace()) end++
        if (end != n) return false
        out[0] = x1.toInt()
        out[1] = y1.toInt()
        out[2] = x2.toInt()
        out[3] = y2.toInt()
        return true
    }

    // Packs `(endIndex << 32) | (parsedInt & 0xFFFFFFFF)` into a single Long to avoid heap allocation.
    private fun parseIntToken(s: String, start: Int, delim: Char): Long {
        var i = start
        val n = s.length
        if (i >= n) return Long.MIN_VALUE
        var neg = false
        if (s[i] == '-') {
            neg = true
            i++
        }
        val digitStart = i
        var acc = 0
        while (i < n) {
            val c = s[i]
            if (c == delim) break
            val d = c - '0'
            if (d !in 0..9) return Long.MIN_VALUE
            acc = acc * 10 + d
            i++
        }
        if (i == digitStart || i >= n || s[i] != delim) return Long.MIN_VALUE
        val value = if (neg) -acc else acc
        return (i.toLong() shl 32) or (value.toLong() and 0xFFFF_FFFFL)
    }

    internal fun decodeXmlEntities(raw: String): String {
        val firstAmp = raw.indexOf('&')
        if (firstAmp < 0) return raw
        val sb = StringBuilder(raw.length)
        sb.append(raw, 0, firstAmp)
        var i = firstAmp
        val n = raw.length
        while (i < n) {
            val ch = raw[i]
            if (ch == '&') {
                val semi = raw.indexOf(';', i + 1)
                if (semi > i + 1 && semi - i <= 12) {
                    val entity = raw.substring(i + 1, semi)
                    var matched = true
                    when (entity) {
                        "quot" -> sb.append('"')
                        "apos" -> sb.append('\'')
                        "lt" -> sb.append('<')
                        "gt" -> sb.append('>')
                        "amp" -> sb.append('&')
                        "#10", "#13", "#9" -> sb.append(' ')
                        else -> {
                            val cp = when {
                                entity.startsWith("#x") || entity.startsWith("#X") ->
                                    entity.substring(2).toIntOrNull(16)
                                entity.startsWith("#") ->
                                    entity.substring(1).toIntOrNull()
                                else -> null
                            }
                            if (cp != null && Character.isValidCodePoint(cp) && cp !in 0xD800..0xDFFF && cp != 0) {
                                if (cp == 10 || cp == 13 || cp == 9) {
                                    sb.append(' ')
                                } else {
                                    sb.append(Character.toChars(cp))
                                }
                            } else {
                                matched = false
                            }
                        }
                    }
                    if (matched) {
                        i = semi + 1
                        continue
                    }
                }
            }
            sb.append(ch)
            i++
        }
        return sb.toString()
    }
}
