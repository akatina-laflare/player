const {packager}=require('@electron/packager');
packager({dir:'app',out:'out',platform:'darwin',arch:'arm64',overwrite:true,electronVersion:require('electron/package.json').version,name:'Studio Player',appBundleId:'com.laflare.studioplayer',appCategoryType:'public.app-category.music',icon:'icon.icns',asar:true,electronLanguages:['it','en'],
 protocols:[{name:'Studio Player',schemes:['studioplayer']}],darwinDarkModeSupport:true,appCopyright:'LA FLARE'}).then(x=>console.log(x)).catch(e=>{console.error(e);process.exit(1)})
