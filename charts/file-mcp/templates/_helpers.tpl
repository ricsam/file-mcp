{{- define "file-mcp.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "file-mcp.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "file-mcp.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | quote }}
{{ include "file-mcp.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "file-mcp.selectorLabels" -}}
app.kubernetes.io/name: {{ include "file-mcp.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "file-mcp.claimName" -}}
{{- default (include "file-mcp.fullname" .) .Values.persistence.existingClaim }}
{{- end }}

{{- define "file-mcp.secretName" -}}
{{- default (include "file-mcp.fullname" .) .Values.secrets.existingSecret }}
{{- end }}

{{- define "file-mcp.baseUrl" -}}
{{- $u := required "baseUrl is required, e.g. --set baseUrl=https://files.example.com" .Values.baseUrl -}}
{{- if not (regexMatch "^https?://[^/?#@]+/?$" $u) -}}
{{- fail "baseUrl must be an http(s) origin without path, query or credentials" -}}
{{- end -}}
{{- trimSuffix "/" $u -}}
{{- end }}
