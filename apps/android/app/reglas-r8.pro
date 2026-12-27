# R8 en las versiones release y medida (build.gradle.kts). Lo que se llama desde fuera de Kotlin ya queda protegido: el
# puente con la página (@JavascriptInterface), por las reglas de Android, y las actividades y el servicio, por el
# manifiesto. Media3 y OkHttp traen las suyas.

# Sin cambiar los nombres: el código es público y el registro (GoodTTVMedia3, GoodTTVRed) escribe el de cada error.
-dontobfuscate
