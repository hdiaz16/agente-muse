# Seguimiento de pendientes

## Al registrar
1. Guarda el pendiente con `remember`, con fecha si la hay:
   "Pendiente: <qué> (para <fecha>)".
2. Si tiene hora o cadencia de revisión, crea una tarea programada
   (namespace `schedule`) con condición de término clara.

## Al revisar
1. Busca en memoria con `recall` los pendientes abiertos.
2. Para cada uno: ¿sigue vigente?, ¿ya se resolvió por fuera?, ¿venció?
3. Reporta solo cambios o vencimientos; sin novedad, silencio.

## Al cerrar
1. Cuando haya evidencia de que terminó, anótalo en memoria como cerrado
   con fecha y borra su tarea programada.
2. Un paso parcial no cierra el pendiente.