// How the framework's methods get onto the app's controllers.
//
// A controller does not extend a framework class: the framework copies its
// methods (returnJson, validate, beforeAction, …) onto the prototype. A method
// that the app wrote itself keeps its name. The framework's own code still
// reaches the framework's method of that name, through callFramework().

// Every function this file ever copied. It tells a method of the framework from
// a method of the app, also after an app replaced one with extendController().
const copied = new WeakSet();

// On a prototype: the framework's methods whose names the app has taken.
const TAKEN = Symbol('mastercontroller.taken');

function descriptorOf(object, name) {
    for (let at = object; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
        const found = Object.getOwnPropertyDescriptor(at, name);
        if (found) return found;
    }
    return undefined;
}

/**
 * Copy the framework's methods onto a controller class. Safe to call for every request.
 * @param {Function} Control - The app's controller class
 * @param {Object} methods - name -> function (master.controllerList)
 */
function addFrameworkMethods(Control, methods) {
    const prototype = Control.prototype;
    for (const name of Object.keys(methods)) {
        if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
        const method = methods[name];
        const present = descriptorOf(prototype, name);
        if (present && present.value === method) continue;
        if (typeof method === 'function') copied.add(method);

        const ofTheApp = present && !(typeof present.value === 'function' && copied.has(present.value));
        // Names with an underscore are the framework's own machinery.
        if (ofTheApp && !name.startsWith('_')) {
            if (!Object.hasOwn(prototype, TAKEN)) Object.defineProperty(prototype, TAKEN, { value: Object.create(null) });
            prototype[TAKEN][name] = method;
            continue;
        }
        prototype[name] = method;
    }
}

/**
 * Call the framework's method of this name, also when the app has a method of that name.
 * A function set on the controller object itself comes first, as with any method.
 */
function callFramework(control, name, ...args) {
    const own = Object.hasOwn(control, name) && typeof control[name] === 'function';
    const method = (!own && control[TAKEN] && control[TAKEN][name]) || control[name];
    return method.apply(control, args);
}

/** Is this function one of the framework's? Such a method is not an action. */
function isFrameworkMethod(method) {
    return copied.has(method);
}

export { addFrameworkMethods, callFramework, isFrameworkMethod };
